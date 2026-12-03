import { addAbortListener } from 'node:events'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { configCenterServiceId, configWatchMethod, decodeConfigWatchRequest } from '@ainess/config-center-shared'
import { listenMicro, type MicroServer } from '@ainess/micro'
import { RegistryClient } from '@ainess/registry-client'
import { RpcMode, type RpcAddress } from '@ainess/rpc'
import { isTimerDelay } from '@ainess/runtime'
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
      registry: registryAddress, host, port, directory,
      debounceMs: debounce = 75, rescanIntervalMs: rescan = 5000, heartbeatMs = 10_000, signal, onError,
    } = options
    const subscriptions = new ConfigSubscriptions(interval('heartbeatMs', heartbeatMs))
    const debounceMs = interval('debounceMs', debounce)
    const rescanIntervalMs = interval('rescanIntervalMs', rescan)
    const registry = await RegistryClient.connect(registryAddress, { signal })
    const cancelRegistration = signal && addAbortListener(signal, () => {
      // Config Center owns the control connection, so closing it cancels any pending registration.
      void registry.close().catch(() => {})
    })
    let files: ConfigFiles | undefined
    try {
      files = await ConfigFiles.open({
        directory: resolve(directory ?? join(homedir(), '.registry', 'configs')),
        debounceMs,
        rescanIntervalMs,
        signal,
        onError,
      }, (namespace, document) => subscriptions.commit(namespace, document))
      const listener = await listenMicro({
        host, port,
        services: [configCenterServiceId],
        registry,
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
      const failure: unknown = signal?.aborted ? signal.reason : error
      await Promise.all([files?.close(), registry.close()])
      throw failure
    } finally {
      cancelRegistration?.[Symbol.dispose]()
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
