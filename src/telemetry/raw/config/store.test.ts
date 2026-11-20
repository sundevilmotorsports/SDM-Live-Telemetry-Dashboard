import { createHash, webcrypto } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_LOGGER_CONFIG_URL, LOGGER_CONFIG_LIMITS, LoggerConfigStore, type LoggerConfigStoreOptions } from './index'

function json(name: string) {
  return JSON.stringify({ can_devices: [{ id: 1, fd: false, extended: false, signals: { Fixed: [{ name, start: 0, len: 1 }] } }] })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function setup(options: Partial<LoggerConfigStoreOptions<readonly string[]>> = {}) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(json('github')))
  const prepare = vi.fn<LoggerConfigStoreOptions<readonly string[]>['prepare']>(candidate => candidate.catalog.names)
  const beforeActivate = vi.fn<LoggerConfigStoreOptions<readonly string[]>['beforeActivate']>()
  const store = new LoggerConfigStore({ fetch, prepare, beforeActivate, ...options })
  return { store, fetch, prepare, beforeActivate }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('LoggerConfigStore', () => {
  it('starts lazy, deduplicates startup, and holds stable snapshots', async () => {
    const { store, fetch, beforeActivate } = setup()
    const idle = store.getSnapshot()
    expect(idle.status).toBe('idle')
    expect(store.getSnapshot()).toBe(idle)
    expect(fetch).not.toHaveBeenCalled()
    const read = vi.fn(store.getSnapshot)
    const unsubscribe = store.subscribe(read)
    const loading = store.ensureLoaded()
    expect(store.getSnapshot()).toMatchObject({ status: 'loading', runtime: null })
    expect(store.ensureLoaded()).toBe(loading)
    expect(await loading).toMatchObject({ status: 'ready', runtime: { generation: 1, mapping: ['github'] } })
    const ready = store.getSnapshot()
    expect(await store.ensureLoaded()).toMatchObject({ status: 'ready', runtime: ready.runtime })
    expect(store.getSnapshot()).toBe(ready)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith(DEFAULT_LOGGER_CONFIG_URL, { signal: expect.any(AbortSignal), cache: 'no-cache' })
    expect(beforeActivate).toHaveBeenCalledTimes(1)
    expect(read.mock.results.map(result => result.value.status)).toEqual(['loading', 'ready'])
    expect(Object.isFrozen(ready)).toBe(true)
    expect(Object.isFrozen(ready.runtime?.source)).toBe(true)
    unsubscribe()
    await store.applyText(json('local'))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('distinguishes HTTP, network, JSON and validation failures; only explicit retry fetches again', async () => {
    const { store, fetch, beforeActivate } = setup()
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response('{'))
      .mockResolvedValueOnce(new Response('{}'))
    for (const [i, kind] of ['http', 'fetch', 'json', 'validation'].entries()) {
      const result = await (i ? store.retry() : store.ensureLoaded())
      expect(result).toMatchObject({ status: 'error', error: { kind } })
      const failed = store.getSnapshot()
      expect(failed.status).toBe('error')
      expect(await store.ensureLoaded()).toEqual(result)
      expect(store.getSnapshot()).toBe(failed)
      expect(fetch).toHaveBeenCalledTimes(i + 1)
    }
    expect(beforeActivate).not.toHaveBeenCalled()
    expect(await store.retry()).toMatchObject({ status: 'ready' })
    expect(fetch).toHaveBeenCalledTimes(5)
  })

  it('does not read oversized files, and caps UTF-8 paste and chunked responses', async () => {
    const { store, fetch, beforeActivate } = setup()
    const tooBig = { name: 'big.json', size: LOGGER_CONFIG_LIMITS.bytes + 1, text: vi.fn(async () => '{}') }
    expect(await store.applyFile(tooBig)).toMatchObject({ error: { kind: 'size' } })
    expect(tooBig.text).not.toHaveBeenCalled()
    expect(await store.applyText('é'.repeat(LOGGER_CONFIG_LIMITS.bytes))).toMatchObject({ error: { kind: 'size' } })
    const cancel = vi.fn()
    fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(LOGGER_CONFIG_LIMITS.bytes)); controller.enqueue(new Uint8Array(1)) },
      cancel,
    })))
    expect(await store.retry()).toMatchObject({ error: { kind: 'size' } })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(beforeActivate).not.toHaveBeenCalled()
  })

  it('supersedes a pending startup fetch without waiting for it to settle', async () => {
    const { store, fetch, beforeActivate } = setup()
    const network = deferred<Response>()
    fetch.mockReturnValueOnce(network.promise)
    const old = store.ensureLoaded()
    await Promise.resolve()
    const signal = fetch.mock.calls[0]?.[1]?.signal
    const newer = store.applyText(json('local'))
    expect(signal?.aborted).toBe(true)
    expect(await old).toEqual({ status: 'superseded' })
    expect(await newer).toMatchObject({ status: 'ready', runtime: { mapping: ['local'] } })
    const snapshot = store.getSnapshot()
    network.resolve(new Response(json('obsolete')))
    await Promise.resolve()
    expect(store.getSnapshot()).toBe(snapshot)
    expect(beforeActivate).toHaveBeenCalledTimes(1)
  })

  it('keeps the runtime and skips confirmation/reset on validation or preparation failure', async () => {
    const { store, prepare, beforeActivate } = setup()
    await store.ensureLoaded()
    const { runtime } = store.getSnapshot()
    const confirmReset = vi.fn(() => true)
    expect(await store.applyText('{}', { confirmReset })).toMatchObject({ error: { kind: 'validation' } })
    prepare.mockRejectedValueOnce(new Error('resolver rejected'))
    expect(await store.applyText(json('bad'), { confirmReset })).toMatchObject({ error: { kind: 'prepare' } })
    expect(store.getSnapshot()).toMatchObject({ status: 'ready', pending: null, replacementError: { kind: 'prepare' } })
    expect(store.getSnapshot().runtime).toBe(runtime)
    expect(confirmReset).not.toHaveBeenCalled()
    expect(beforeActivate).toHaveBeenCalledTimes(1)
  })

  it('waits for asynchronous prepare, then confirms, resets, and publishes in order', async () => {
    const { store, prepare, beforeActivate } = setup()
    await store.ensureLoaded()
    const old = store.getSnapshot().runtime
    const entered = deferred<void>()
    const prepared = deferred<readonly string[]>()
    const events: string[] = []
    prepare.mockImplementationOnce(() => { events.push('prepare'); entered.resolve(); return prepared.promise })
    beforeActivate.mockImplementationOnce(candidate => {
      events.push('reset')
      expect(candidate.mapping).toEqual(['mapped'])
      expect(store.getSnapshot().runtime).toBe(old)
    })
    store.subscribe(() => { if (store.getSnapshot().generation === 2) events.push('published') })
    const replacement = store.applyText(json('new'), { confirmReset(summary) {
      events.push('confirm')
      expect(summary).toMatchObject({ deviceCount: 1, channelCount: 1, source: { kind: 'paste' } })
      return true
    } })
    await entered.promise
    expect(store.getSnapshot()).toMatchObject({ status: 'ready', pending: { action: 'replace' } })
    expect(store.getSnapshot().runtime).toBe(old)
    expect(events).toEqual(['prepare'])
    prepared.resolve(['mapped'])
    expect(await replacement).toMatchObject({ status: 'ready', runtime: { mapping: ['mapped'] } })
    expect(events).toEqual(['prepare', 'confirm', 'reset', 'published'])
  })

  it('cancels with no reset and restores the exact previous snapshot', async () => {
    const { store, beforeActivate } = setup()
    await store.ensureLoaded()
    const previous = store.getSnapshot()
    expect(await store.applyText(json('cancelled'), { confirmReset: () => false })).toEqual({ status: 'cancelled' })
    expect(store.getSnapshot()).toBe(previous)
    expect(beforeActivate).toHaveBeenCalledTimes(1)
  })

  it.each(['prepare', 'confirm'] as const)('discards a superseded %s even if it resolves later', async stage => {
    const { store, prepare, beforeActivate } = setup()
    await store.ensureLoaded()
    const entered = deferred<void>()
    const mapping = deferred<readonly string[]>()
    const confirmation = deferred<boolean>()
    if (stage === 'prepare') prepare.mockImplementationOnce(() => { entered.resolve(); return mapping.promise })
    const old = store.applyText(json('old'), { confirmReset: () => { entered.resolve(); return confirmation.promise } })
    await entered.promise
    expect(await store.applyText(json('new'))).toMatchObject({ status: 'ready', runtime: { mapping: ['new'] } })
    expect(await old).toEqual({ status: 'superseded' })
    const snapshot = store.getSnapshot()
    mapping.resolve(['obsolete'])
    confirmation.resolve(true)
    await Promise.resolve()
    expect(store.getSnapshot()).toBe(snapshot)
    expect(beforeActivate.mock.calls.map(([candidate]) => candidate.mapping)).toEqual([['github'], ['new']])
  })

  it('blocks on reset failure, invalidates old generations, and retries the exact prepared candidate', async () => {
    const { store, fetch, prepare, beforeActivate } = setup()
    await store.ensureLoaded()
    const previousGeneration = store.getSnapshot().generation
    const fail = () => { throw new Error('clear failed') }
    beforeActivate.mockImplementationOnce(fail).mockImplementationOnce(fail)
    expect(await store.applyText(json('candidate'))).toMatchObject({ error: { kind: 'reset' } })
    const blocked = store.getSnapshot()
    expect(blocked).toMatchObject({ status: 'blocked', generation: previousGeneration + 1, runtime: null, pending: null })
    expect(await store.ensureLoaded()).toEqual({ status: 'error', error: blocked.error })
    expect(fetch).toHaveBeenCalledTimes(1)
    const failedReplacement = await store.applyText('{}')
    expect(failedReplacement).toMatchObject({ error: { kind: 'validation' } })
    expect(store.getSnapshot()).toMatchObject({ status: 'blocked', error: blocked.error, runtime: null })
    expect(await store.resetRawTelemetry()).toMatchObject({ error: { kind: 'reset' } })
    expect(store.getSnapshot()).toMatchObject({ status: 'blocked', runtime: null })
    expect(await store.resetRawTelemetry()).toMatchObject({ status: 'ready', runtime: { mapping: ['candidate'] } })
    expect(beforeActivate.mock.calls[1]?.[0]).toBe(beforeActivate.mock.calls[3]?.[0])
    expect(prepare).toHaveBeenCalledTimes(2)
  })

  it('can leave blocked by resetting for a different candidate', async () => {
    const { store, beforeActivate } = setup()
    beforeActivate.mockImplementationOnce(() => { throw new Error('clear failed') })
    await store.ensureLoaded()
    expect(store.getSnapshot()).toMatchObject({ status: 'blocked', generation: 1, runtime: null })
    expect(await store.applyText(json('different'))).toMatchObject({ status: 'ready',
      runtime: { generation: 2, mapping: ['different'] },
    })
    expect(await store.resetRawTelemetry()).toEqual({ status: 'cancelled' })
    expect(beforeActivate).toHaveBeenCalledTimes(2)
  })

  it('does not allow synchronous prepare, confirm, reset or notification hooks to start another operation', async () => {
    const { store, prepare, beforeActivate } = setup()
    const nested: ReturnType<typeof store.applyText>[] = []
    const reenter = () => { nested.push(store.applyText(json('nested'))) }
    store.subscribe(reenter)
    prepare.mockImplementationOnce(candidate => { reenter(); return candidate.catalog.names })
    beforeActivate.mockImplementationOnce(reenter)
    expect(await store.applyText(json('outer'), { confirmReset: () => { reenter(); return true } })).toMatchObject({
      status: 'ready', runtime: { generation: 1, mapping: ['outer'] },
    })
    expect(nested).toHaveLength(5)
    for (const promise of nested) expect(await promise).toMatchObject({ error: { kind: 'reentrant' } })
  })

  it.each(['fetch', 'body', 'file', 'prepare', 'confirm'] as const)('bounds a hung %s operation', async stage => {
    vi.stubGlobal('crypto', undefined)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const { store, fetch, prepare, beforeActivate } = setup({ timeoutMs: 30 })
    const never = new Promise<never>(() => {})
    const bodyCancel = vi.fn(() => never)
    if (stage === 'fetch') fetch.mockReturnValueOnce(never)
    if (stage === 'body') fetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel: bodyCancel })))
    if (stage === 'prepare') prepare.mockReturnValueOnce(never)
    const operation = stage === 'file' ? store.applyFile({ name: 'hung.json', size: 2, text: () => never })
      : stage === 'confirm' ? store.applyText(json('paste'), { confirmReset: () => never }) : store.ensureLoaded()
    await vi.advanceTimersByTimeAsync(31)
    expect(await operation).toMatchObject({ status: 'error', error: { kind: 'timeout' } })
    expect(store.getSnapshot()).toMatchObject({ status: 'error', pending: null, runtime: null })
    expect(beforeActivate).not.toHaveBeenCalled()
    if (stage === 'body') expect(bodyCancel).toHaveBeenCalledTimes(1)
  })

  it('hashes the whole logger file canonically across sources, without extensions', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const { store, fetch } = setup({ extensions: { can_devices: [{ id: 2, fd: false, extended: false, signals: { Fixed: [] } }] } })
    const fromNetwork = '{ "can_devices": [], "settings": { "b": true, "a": null } }'
    const fromFile = '{\n"settings": {"a":null,"b":true},"can_devices":[]}'
    const hash = createHash('sha256').update('{"can_devices":[],"settings":{"a":null,"b":true}}').digest('hex')
    fetch.mockResolvedValueOnce(new Response(fromNetwork))
    expect(await store.ensureLoaded()).toMatchObject({ runtime: { source: { kind: 'github', loggerConfigHash: hash },
      loggerConfig: { can_devices: [] }, decoderConfig: { can_devices: [{ id: 2 }] },
    } })
    expect(await store.applyFile({ name: 'upload.json', size: fromFile.length, text: async () => fromFile })).toMatchObject({
      runtime: { source: { kind: 'file', filename: 'upload.json', loggerConfigHash: hash } },
    })
    expect(await store.applyText(fromFile)).toMatchObject({ runtime: { source: { kind: 'paste', loggerConfigHash: hash } } })
    vi.stubGlobal('crypto', undefined)
    expect(await store.applyText(fromFile)).toMatchObject({ runtime: { source: { loggerConfigHash: null } } })
  })

  it('activates without a hash when the digest stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    vi.stubGlobal('crypto', { subtle: { digest: () => new Promise(() => {}) } })
    const { store } = setup({ timeoutMs: 400 })
    const activation = store.applyText(json('paste'))
    await vi.advanceTimersByTimeAsync(101)
    expect(await activation).toMatchObject({ status: 'ready', runtime: { source: { loggerConfigHash: null } } })
  })
})
