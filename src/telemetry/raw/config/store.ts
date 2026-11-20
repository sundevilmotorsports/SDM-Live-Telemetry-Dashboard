import { buildLoggerCatalog, type LoggerCatalog } from './catalog'
import { composeLoggerConfig, validateLoggerConfig, type ConfigIssue, type LoggerConfig } from './schema'
import { abortable, checkSize, checkTextSize, ConfigSizeError, DEFAULT_LOGGER_CONFIG_URL, loggerConfigHash, readText } from './input'

export type ConfigSource =
  | { readonly kind: 'github'; readonly url: string }
  | { readonly kind: 'file'; readonly filename: string }
  | { readonly kind: 'paste' }

export type ConfigSourceMetadata = ConfigSource & {
  readonly loadedAtMs: number
  /** SHA-256 of the logger file only, not the effective decoder config. Null means unavailable. */
  readonly loggerConfigHash: string | null
}

export interface LoggerConfigCandidate {
  readonly loggerConfig: LoggerConfig
  readonly decoderConfig: LoggerConfig
  readonly catalog: LoggerCatalog
  readonly source: ConfigSourceMetadata
}

export interface PreparedLoggerConfig<Mapping> extends LoggerConfigCandidate {
  /** Opaque host-owned data. The host must treat it as immutable once returned from prepare. */
  readonly mapping: Mapping
}

export interface LoggerConfigRuntime<Mapping> extends PreparedLoggerConfig<Mapping> {
  readonly generation: number
}

export interface ConfigSummary {
  readonly source: ConfigSourceMetadata
  readonly deviceCount: number
  readonly channelCount: number
}

export interface ConfigActionOptions {
  readonly confirmReset?: (summary: ConfigSummary, signal: AbortSignal) => boolean | PromiseLike<boolean>
}

export interface LoggerConfigStoreOptions<Mapping> {
  readonly defaultUrl?: string
  readonly extensions?: unknown
  readonly prepare: (candidate: LoggerConfigCandidate, signal: AbortSignal) => Mapping | PromiseLike<Mapping>
  /** Must stop and clear the host's raw pipeline synchronously. Never start it here. */
  readonly beforeActivate: (prepared: PreparedLoggerConfig<Mapping>) => void
  readonly fetch?: typeof globalThis.fetch
  /** Whole-operation deadline, from input acquisition through confirmation. Default: 60 seconds. */
  readonly timeoutMs?: number
}

export type ConfigErrorKind = 'fetch' | 'http' | 'read' | 'size' | 'json' | 'validation'
  | 'prepare' | 'confirm' | 'timeout' | 'reset' | 'reentrant'

export interface ConfigError {
  readonly kind: ConfigErrorKind
  readonly message: string
  readonly issues?: readonly ConfigIssue[]
}

export type ConfigActionResult<Mapping> =
  | { readonly status: 'ready'; readonly runtime: LoggerConfigRuntime<Mapping> }
  | { readonly status: 'error'; readonly error: ConfigError }
  | { readonly status: 'cancelled' | 'superseded' }

export interface LoggerConfigSnapshot<Mapping> {
  readonly status: 'idle' | 'loading' | 'ready' | 'error' | 'blocked'
  readonly generation: number
  readonly runtime: LoggerConfigRuntime<Mapping> | null
  /** Initial-load or blocked-reset error. */
  readonly error: ConfigError | null
  readonly pending: { readonly action: 'load' | 'replace' | 'reset'; readonly source: ConfigSource } | null
  readonly replacementError: ConfigError | null
}

/** Structural subset of File; a stream lets the size cap be enforced as data arrives. */
export interface LoggerConfigFile {
  readonly name: string
  readonly size: number
  stream?(): ReadableStream<Uint8Array>
  text(): Promise<string>
}

type Action = NonNullable<LoggerConfigSnapshot<unknown>['pending']>['action']
type Acquire = (operation: Operation<unknown>) => string | Promise<string>
interface Operation<Mapping> {
  readonly base: LoggerConfigSnapshot<Mapping>
  readonly controller: AbortController
  readonly promise: Promise<ConfigActionResult<Mapping>>
  readonly deadline: number
  stage: ConfigErrorKind
}

class Failed extends Error {
  constructor(readonly detail: ConfigError) { super(detail.message) }
}

function errorOf(kind: ConfigErrorKind, message: string): ConfigError {
  return Object.freeze({ kind, message })
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error'
}

function validated(result: ReturnType<typeof validateLoggerConfig>): LoggerConfig {
  if (result.ok) return result.config
  throw new Failed(Object.freeze({ kind: 'validation', issues: result.issues,
    message: result.issues.map(issue => `${issue.path}: ${issue.message}`).join('\n') }))
}

const SUPERSEDED = Symbol('superseded config operation')

export class LoggerConfigStore<Mapping> {
  private snapshot: LoggerConfigSnapshot<Mapping> = Object.freeze({
    status: 'idle', generation: 0, runtime: null, error: null, pending: null, replacementError: null,
  })
  private readonly listeners = new Set<() => void>()
  private readonly options: LoggerConfigStoreOptions<Mapping>
  private readonly timeoutMs: number
  private current: Operation<Mapping> | undefined
  private blockedCandidate: PreparedLoggerConfig<Mapping> | undefined
  private guarded = false

  constructor(options: LoggerConfigStoreOptions<Mapping>) {
    this.options = { ...options }
    this.timeoutMs = options.timeoutMs ?? 60_000
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 2_147_483_647) {
      throw new RangeError('timeoutMs must be between 1 and 2147483647')
    }
  }

  readonly getSnapshot = (): LoggerConfigSnapshot<Mapping> => this.snapshot

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  readonly ensureLoaded = (): Promise<ConfigActionResult<Mapping>> => {
    const { status, runtime, error } = this.snapshot
    if (runtime) return Promise.resolve({ status: 'ready', runtime })
    if (error) return Promise.resolve({ status: 'error', error })
    if (this.current) return this.current.promise
    return this.loadGitHubConfig()
  }

  readonly retry = (): Promise<ConfigActionResult<Mapping>> => this.loadGitHubConfig()

  readonly loadGitHubConfig = (options?: ConfigActionOptions): Promise<ConfigActionResult<Mapping>> => {
    const url = this.options.defaultUrl ?? DEFAULT_LOGGER_CONFIG_URL
    const source = Object.freeze({ kind: 'github' as const, url })
    return this.replace(source, options, async op => {
      const signal = op.controller.signal
      op.stage = 'fetch'
      const fetcher = this.options.fetch ?? globalThis.fetch
      const response = await this.guard(() => fetcher(url, { signal, cache: 'no-cache' }))
      if (signal.aborted || !response.ok) {
        void response.body?.cancel().catch(() => {})
        signal.throwIfAborted()
        throw new Failed(errorOf('http', `Logger config request returned HTTP ${response.status}`))
      }
      op.stage = 'read'
      const length = response.headers.get('content-length')
      if (length && Number(length) > 0) {
        try { checkSize(Number(length)) }
        catch (error) { void response.body?.cancel().catch(() => {}); throw error }
      }
      return response.body ? readText(response.body, signal) : ''
    })
  }

  readonly applyFile = (file: LoggerConfigFile, options?: ConfigActionOptions): Promise<ConfigActionResult<Mapping>> =>
    this.replace(Object.freeze({ kind: 'file', filename: file.name }), options, op => {
      op.stage = 'read'
      checkSize(file.size)
      const stream = this.guard(() => file.stream?.())
      return stream ? readText(stream, op.controller.signal) : this.guard(() => file.text())
    })

  readonly applyText = (text: string, options?: ConfigActionOptions): Promise<ConfigActionResult<Mapping>> =>
    this.replace(Object.freeze({ kind: 'paste' }), options, () => text)

  readonly resetRawTelemetry = (): Promise<ConfigActionResult<Mapping>> => {
    if (this.guarded) return this.reentrant()
    const prepared = this.blockedCandidate
    if (!prepared) return Promise.resolve({ status: 'cancelled' })
    return this.start('reset', prepared.source, () => Promise.resolve(prepared))
  }

  private replace(source: ConfigSource, options: ConfigActionOptions | undefined, acquire: Acquire) {
    return this.start(this.snapshot.runtime || this.snapshot.status === 'blocked' ? 'replace' : 'load', source, async op => {
      const signal = op.controller.signal
      const text = await acquire(op)
      this.checkDeadline(op)
      checkTextSize(text)
      op.stage = 'json'
      const input: unknown = JSON.parse(text)
      op.stage = 'validation'
      const loggerConfig = validated(validateLoggerConfig(input))
      const decoderConfig = this.options.extensions === undefined ? loggerConfig :
        validated(composeLoggerConfig(loggerConfig, this.options.extensions))
      const catalog = buildLoggerCatalog(decoderConfig)
      const hash = await loggerConfigHash(input, Math.min(250, this.timeoutMs / 4), signal)
      this.checkDeadline(op)
      const metadata: ConfigSourceMetadata = Object.freeze({ ...source, loadedAtMs: Date.now(), loggerConfigHash: hash })
      const candidate: LoggerConfigCandidate = Object.freeze({ loggerConfig, decoderConfig, catalog, source: metadata })
      op.stage = 'prepare'
      const mapping = await this.guard(() => this.options.prepare(candidate, signal))
      this.checkDeadline(op)
      const prepared = Object.freeze({ ...candidate, mapping })
      if (options?.confirmReset) {
        op.stage = 'confirm'
        const confirm = options.confirmReset
        const summary = Object.freeze({ source: metadata, deviceCount: decoderConfig.can_devices.length, channelCount: catalog.slotCount })
        if (!await this.guard(() => confirm(summary, signal))) return null
      }
      return prepared
    })
  }

  private start(action: Action, source: ConfigSource, work: (op: Operation<Mapping>) => Promise<PreparedLoggerConfig<Mapping> | null>) {
    if (this.guarded) return this.reentrant()
    const previous = this.current
    const base = previous?.base ?? this.snapshot
    const controller = new AbortController()
    const promise = Promise.resolve().then(() => this.run(op, work))
    const op: Operation<Mapping> = { base, controller, promise, deadline: performance.now() + this.timeoutMs, stage: 'read' }
    this.current = op
    this.guard(() => {
      previous?.controller.abort(SUPERSEDED)
      this.publish({ ...base, status: action === 'load' ? 'loading' : base.status,
        error: action === 'load' ? null : base.error, pending: Object.freeze({ action, source }), replacementError: null })
    })
    return promise
  }

  private async run(op: Operation<Mapping>, work: (op: Operation<Mapping>) => Promise<PreparedLoggerConfig<Mapping> | null>): Promise<ConfigActionResult<Mapping>> {
    const timeout = this.timeoutFailure()
    const timer = setTimeout(() => this.guard(() => op.controller.abort(timeout)), Math.max(0, op.deadline - performance.now()))
    try {
      this.checkDeadline(op)
      const prepared = await abortable(work(op), op.controller.signal)
      this.checkDeadline(op)
      if (this.current !== op) return { status: 'superseded' }
      this.current = undefined
      if (!prepared) {
        this.publish(op.base)
        return { status: 'cancelled' }
      }
      return this.activate(prepared)
    } catch (error) {
      if (this.current !== op) return { status: 'superseded' }
      this.current = undefined
      const detail = error instanceof Failed ? error.detail : error instanceof ConfigSizeError
        ? errorOf('size', error.message) : errorOf(op.stage, describe(error))
      const keepState = op.base.runtime !== null || op.base.status === 'blocked'
      this.publish({ ...op.base, status: keepState ? op.base.status : 'error',
        error: keepState ? op.base.error : detail, replacementError: keepState ? detail : null })
      return { status: 'error', error: detail }
    } finally {
      clearTimeout(timer)
    }
  }

  private activate(prepared: PreparedLoggerConfig<Mapping>): ConfigActionResult<Mapping> {
    const generation = this.snapshot.generation + 1
    try {
      // TypeScript's void callback type also accepts async functions. Fail closed if one slips through.
      this.guard(() => {
        const result: unknown = this.options.beforeActivate(prepared)
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          void Promise.resolve(result).catch(() => {})
          throw new Error('beforeActivate must be synchronous')
        }
      })
    } catch (error) {
      const detail = errorOf('reset', `Raw telemetry reset failed: ${describe(error)}`)
      this.blockedCandidate = prepared
      this.publish({ status: 'blocked', generation, runtime: null, error: detail, pending: null, replacementError: null })
      return { status: 'error', error: detail }
    }
    const runtime = Object.freeze({ ...prepared, generation })
    this.blockedCandidate = undefined
    this.publish({ status: 'ready', generation, runtime, error: null, pending: null, replacementError: null })
    return { status: 'ready', runtime }
  }

  private timeoutFailure(): Failed {
    return new Failed(errorOf('timeout', `Logger config operation timed out after ${this.timeoutMs} ms`))
  }

  private checkDeadline(op: Operation<Mapping>): void {
    op.controller.signal.throwIfAborted()
    if (performance.now() >= op.deadline) {
      const failure = this.timeoutFailure()
      this.guard(() => op.controller.abort(failure))
      throw failure
    }
  }

  private reentrant(): Promise<ConfigActionResult<Mapping>> {
    return Promise.resolve({ status: 'error', error: errorOf('reentrant', 'Cannot start a config operation during a synchronous hook or notification') })
  }

  private guard<T>(fn: () => T): T {
    const wasGuarded = this.guarded
    this.guarded = true
    try { return fn() }
    finally { this.guarded = wasGuarded }
  }

  private publish(snapshot: LoggerConfigSnapshot<Mapping>): void {
    if (snapshot === this.snapshot) return
    this.snapshot = Object.freeze(snapshot)
    this.guard(() => {
      for (const listener of [...this.listeners]) {
        // Observer failures must not undo activation or prevent other subscribers from seeing it.
        try { listener() }
        catch (error) { console.error('Logger config subscriber failed', error) }
      }
    })
  }
}
