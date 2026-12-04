import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { configCenterServiceId, configWatchMethod, decodeConfigWatchRequest } from '@ainess/config-center-shared'
import { listenMicro, type MicroServer } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RpcError, RpcMode, type RpcAddress } from '@ainess/rpc'
import { isTimerDelay } from '@ainess/runtime'
import { waitForSignal } from '@ainess/runtime/abort'
import { ConfigFiles } from './files.js'
import { ConfigSubscriptions } from './subscriptions.js'

export interface ConfigCenterServerOptions extends Partial<RpcAddress> {
  registry: RpcAddress
  directory?: string
  debounceMs?: number
  rescanIntervalMs?: number
  heartbeatMs?: number
  signal?: AbortSignal
  onError?: (error: Error) => void
}

function interval(name: string, value: number): number {
  if (!isTimerDelay(value)) {
    throw new RangeError(name + ' must be an integer from 1 to 2147483647')
  }
  return value
}

export class ConfigCenterServer {
  #closing: Promise<void> | undefined

  private constructor(
    private readonly listener: MicroServer,
    private readonly files: ConfigFiles,
    private readonly registry: RegistryClient,
  ) {}

  static async listen(options: ConfigCenterServerOptions): Promise<ConfigCenterServer> {
    const {
      registry: registryAddress, host, port, directory = join(homedir(), '.registry', 'configs'),
      debounceMs: debounce = 75, rescanIntervalMs: rescan = 5000, heartbeatMs = 10_000, signal, onError,
    } = options
    const subscriptions = new ConfigSubscriptions(interval('heartbeatMs', heartbeatMs))
    const debounceMs = interval('debounceMs', debounce)
    const rescanIntervalMs = interval('rescanIntervalMs', rescan)
    const configDirectory = resolve(directory)
    const registry = await RegistryClient.connect(registryAddress, { signal })
    let startupSignal = signal
    let files: ConfigFiles | undefined
    try {
      files = await ConfigFiles.open({
        directory: configDirectory,
        debounceMs,
        rescanIntervalMs,
        signal,
        onError,
      }, (namespace, document) => subscriptions.commit(namespace, document))
      const listener = await listenMicro({
        host, port,
        services: [configCenterServiceId],
        registry: {
          localAddress: registry.localAddress,
          discovery: {
            register: (request, options) => waitForSignal(registry.discovery.register(request, options), signal),
            // On startup cancellation, closing the owned connection removes even confirmed registrations.
            unregister: (request, options) => startupSignal?.aborted
              ? registry.close()
              : registry.discovery.unregister(request, options),
          },
        },
        signal,
        methods: [{
          name: configWatchMethod,
          mode: RpcMode.ServerStream,
          handle({ data, peer, signal }) {
            return subscriptions.watch(decodeConfigWatchRequest(data), peer, signal)
          },
        }],
      })
      if (signal?.aborted) {
        await listener.close()
        signal.throwIfAborted()
      }
      return new ConfigCenterServer(listener, files, registry)
    } catch (error) {
      await Promise.all([files?.close(), registry.close()])
      if (signal?.aborted && error instanceof RpcError &&
        error.code === 'CANCELLED' && Object.is(error.cause, signal.reason)) {
        throw signal.reason
      }
      throw error
    } finally {
      startupSignal = undefined
    }
  }

  get address(): RpcAddress {
    return this.listener.address
  }

  close(): Promise<void> {
    return this.#closing ??= this.stop()
  }

  private async stop(): Promise<void> {
    const filesClosed = this.files.close()
    try {
      await this.listener.close()
    } finally {
      await Promise.all([filesClosed, this.registry.close()])
    }
  }
}
