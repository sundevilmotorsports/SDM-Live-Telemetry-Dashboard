import { LOGGER_CONFIG_LIMITS } from './schema'

export const DEFAULT_LOGGER_CONFIG_URL = 'https://raw.githubusercontent.com/sundevilmotorsports/logger/master/config.json'
const maxBytes = LOGGER_CONFIG_LIMITS.bytes

export class ConfigSizeError extends Error {
  constructor() { super(`Logger config exceeds the ${maxBytes / 1024} KiB limit`) }
}

export function checkSize(bytes: number): void {
  if (bytes > maxBytes) throw new ConfigSizeError()
}

export function checkTextSize(text: string): void {
  // Reject oversized strings before allocating their UTF-8 representation.
  checkSize(text.length)
  checkSize(new TextEncoder().encode(text).byteLength)
}

export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort)
    const abort = () => { cleanup(); reject(signal.reason) }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void work.then(
      value => { cleanup(); resolve(value) },
      error => { cleanup(); reject(error) },
    )
  })
}

export async function readText(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<string> {
  const reader = stream.getReader()
  let complete = false
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const parts: string[] = []
    let bytes = 0
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await abortable(reader.read(), signal)
      if (done) break
      bytes += value.byteLength
      checkSize(bytes)
      if (value.byteLength) parts.push(decoder.decode(value, { stream: true }))
    }
    complete = true
    parts.push(decoder.decode())
    return parts.join('')
  } finally {
    // Cancellation is best effort: a custom transport can ignore it or never settle.
    if (!complete) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > LOGGER_CONFIG_LIMITS.jsonDepth) throw new Error('Too deeply nested to hash')
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, depth + 1)).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(object[key], depth + 1)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Best effort, including on non-secure browser origins and when a digest stalls. */
export async function loggerConfigHash(value: unknown, timeoutMs: number, signal: AbortSignal): Promise<string | null> {
  const controller = new AbortController()
  const abort = () => controller.abort(signal.reason)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const subtle = globalThis.crypto?.subtle
    if (!subtle) return null
    signal.throwIfAborted()
    const bytes = new TextEncoder().encode(canonicalJson(value))
    signal.addEventListener('abort', abort, { once: true })
    timer = setTimeout(() => controller.abort(), timeoutMs)
    const digest = await abortable(subtle.digest('SHA-256', bytes), controller.signal)
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}
