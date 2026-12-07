import { captureFiberScope, watchStartupInterruption } from '@ainess/runtime/cordis'
import type { Context, FiberState } from '@deepseek-ai/cordis'
import { Cluster, Redis, type ClusterNode, type ClusterOptions, type RedisOptions } from 'ioredis'
import { redisClientDrains } from './lifecycle.js'

export type IoredisOptions =
  | (RedisOptions & { startupNodes?: never; clusterOptions?: never })
  | ({ startupNodes: ClusterNode[]; clusterOptions?: ClusterOptions } & { [Key in keyof RedisOptions]?: never })

declare module '@deepseek-ai/cordis' {
  interface Context {
    readonly ioredis: InstanceType<typeof Redis> | InstanceType<typeof Cluster>
  }
}

const active: FiberState.ACTIVE = 2

function pauseStartupRetry(client: Context['ioredis']): () => void {
  if (client instanceof Cluster) {
    const retry = client.options.clusterRetryStrategy
    client.options.clusterRetryStrategy = null
    return () => { client.options.clusterRetryStrategy = retry }
  }

  const { retryStrategy, sentinelRetryStrategy } = client.options
  client.options.retryStrategy = null
  client.options.sentinelRetryStrategy = undefined
  return () => {
    client.options.retryStrategy = retryStrategy
    client.options.sentinelRetryStrategy = sentinelRetryStrategy
  }
}

async function disconnectRedis(client: Redis): Promise<void> {
  client.disconnect()
  // ioredis 5 stops the retry timer but leaves pending commands queued in this state.
  if (client.status !== 'reconnecting') return
  const { options } = client
  const sentinelOptions = options.sentinels?.length
    ? {
      connectTimeout: options.connectTimeout,
      sentinelCommandTimeout: options.sentinelCommandTimeout,
      sentinelRetryStrategy: options.sentinelRetryStrategy,
    }
    : undefined
  if (sentinelOptions) {
    // Sentinel may begin discovery before the connector observes cancellation.
    options.connectTimeout = 100
    options.sentinelCommandTimeout = 100
    options.sentinelRetryStrategy = () => null
  }
  try {
    const cancelled = client.connect().catch(() => {})
    // Close the connector before it can reach ready and resend the queue.
    client.disconnect()
    await cancelled
  } finally {
    if (sentinelOptions) Object.assign(options, sentinelOptions)
  }
}

export async function ioredis(ctx: Context, options: IoredisOptions = {}): Promise<void> {
  const { startupNodes, clusterOptions, ...redisOptions } = options
  if (startupNodes === undefined && (Object.hasOwn(options, 'startupNodes') || clusterOptions !== undefined)) {
    throw new TypeError('startupNodes is required for Redis Cluster')
  }
  if (startupNodes !== undefined && Object.values(redisOptions).some((value) => value !== undefined)) {
    throw new TypeError('Use clusterOptions for Redis Cluster configuration')
  }

  const client = startupNodes === undefined
    ? new Redis({ ...redisOptions, lazyConnect: true })
    : new Cluster(startupNodes, { ...clusterOptions, lazyConnect: true })
  ctx.provide('ioredis', client)

  await ctx.effect(async () => {
    let closing: Promise<unknown> | undefined
    const disconnect = () => {
      if (!closing && (client instanceof Cluster || client.status !== 'end')) {
        const connections = client instanceof Cluster ? client.nodes() : [client]
        const socketsClosed = Promise.all(connections.map(({ stream }) => {
          if (!stream || stream.destroyed) return
          return new Promise<void>((resolve) => stream.once('close', () => resolve()))
        }))
        closing = socketsClosed
        if (client instanceof Cluster) {
          // A pending readiness check can emit ready even after the node pool has closed.
          client.once('ready', () => client.disconnect())
          if (client.status === 'reconnecting') {
            // With no nodes left, quit finalizes the offline queue on both supported major versions.
            const ended = new Promise<void>((resolve) => client.once('end', resolve))
            closing = Promise.all([closing, client.quit(), ended])
          } else {
            // Native disconnect still cleans refresh and subscriber state after end.
            // It can leave the empty pool in disconnecting, which must not start a new queue.
            if (client.status === 'end') client.options.enableOfflineQueue = false
            client.disconnect()
          }
          if (client.options.slotsRefreshInterval) {
            // An in-flight refresh can rearm its timer. With the pool closed, an idle refresh completes synchronously.
            let waitingForRefresh = false
            client.refreshSlotsCache(() => {
              if (waitingForRefresh) client.disconnect()
            })
            waitingForRefresh = true
          }
        } else {
          closing = Promise.all([closing, disconnectRedis(client)])
        }
      }
      return closing
    }
    const restoreRetry = pauseStartupRetry(client)

    // Cluster.connect() can stay pending during discovery or after a failed readiness check.
    let stopClusterStartup: (() => void) | undefined
    const clusterStopped = client instanceof Cluster
      ? new Promise<never>((_, reject) => {
        stopClusterStartup = () => reject(new Error('Redis Cluster disconnected before becoming ready'))
        client.once('end', stopClusterStartup)
      })
      : undefined

    // Cordis drains the startup task before it runs the effect disposer.
    let interrupted = false
    const stopWatching = watchStartupInterruption(ctx, async () => {
      interrupted = true
      stopClusterStartup?.()
      await disconnect()
    })
    let startupError: Error | undefined
    const recordStartupError = (error: Error) => {
      if (!interrupted) startupError = error
    }
    client.on('error', recordStartupError)
    try {
      const connecting = client.connect()
      await (clusterStopped ? Promise.race([connecting, clusterStopped]) : connecting)
    } catch (error) {
      // ioredis reports handshake errors before rejecting connect() with a generic close error.
      const failure = error instanceof Error && error.message === 'Connection is closed.'
        ? startupError ?? error : error
      await disconnect()
      if (!interrupted && ctx.fiber.uid !== null) throw failure
      if (startupError) ctx.logger.error(startupError)
    } finally {
      client.off('error', recordStartupError)
      stopWatching()
      if (stopClusterStartup) client.off('end', stopClusterStartup)
      restoreRetry()
    }
    if (interrupted || ctx.fiber.uid === null) return disconnect

    const scope = captureFiberScope(ctx)
    let draining = false
    const closingNodes = new Map<Redis, Promise<void>>()
    const stopNodeRetry = (node: Redis) => {
      node.options.retryStrategy = null
      if (node.status !== 'reconnecting' || closingNodes.has(node)) return
      const closed = disconnectRedis(node)
      closingNodes.set(node, closed)
      void closed.catch(() => {})
    }
    const closeIfOffline = () => {
      if (draining && client.status !== 'ready' && client.status !== 'end') void disconnect()?.catch(() => {})
    }
    const beginDrain = () => {
      if (draining) return
      draining = true
      if (client instanceof Cluster) {
        // Ready shards still service cleanup. A lost shard must finish its native queue without retrying.
        client.options.retryDelayOnFailover = 0
        client.on('+node', stopNodeRetry)
        for (const node of client.nodes()) stopNodeRetry(node)
      }
      closeIfOffline()
    }
    redisClientDrains.set(client, beginDrain)
    // Cordis announces retirement before waiting for the dependent effects.
    ctx.on('internal/status', (fiber, previous) => {
      if (previous === active && scope.owns(fiber)) beginDrain()
    })
    client.on('close', closeIfOffline)
    return async () => {
      redisClientDrains.delete(client)
      client.off('close', closeIfOffline)
      if (client instanceof Cluster) client.off('+node', stopNodeRetry)
      await Promise.all([disconnect(), ...closingNodes.values()])
    }
  })
}
