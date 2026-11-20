export interface CanSignal {
  readonly name: string
  readonly start: number
  readonly len: number
  readonly signed?: boolean
  readonly big_endian?: boolean
  readonly scale?: number | null
  readonly offset?: number
}

export interface CanMuxGroup {
  readonly type_val: number
  readonly signals: readonly CanSignal[]
}

export interface CanDevice {
  readonly id: number
  readonly extended: boolean
  readonly fd: boolean
  readonly bus?: string
  readonly signals: { readonly Fixed: readonly CanSignal[] } | {
    readonly Muxed: { readonly byte: number; readonly groups: readonly CanMuxGroup[] }
  }
}

export interface AdcChannel {
  readonly name: string
  readonly channel: number
}

export interface LoggerConfig {
  readonly can_devices: readonly CanDevice[]
  readonly adc_channels?: readonly AdcChannel[]
}

export type CanExtensions = Pick<LoggerConfig, 'can_devices'>

// The upstream fixture is ~10 KiB, 27 devices, 73 CAN signals and 7 ADC inputs.
// These caps leave room for larger configurations while bounding parsing and catalog work.
export const LOGGER_CONFIG_LIMITS = Object.freeze({
  bytes: 256 * 1024,
  devices: 512,
  signals: 4096,
  signalsPerGroup: 128,
  muxGroups: 256,
  adcChannels: 256,
  nameLength: 128,
  jsonDepth: 64,
})

export interface ConfigIssue {
  readonly path: string
  readonly message: string
}

export type ConfigValidationResult =
  | { readonly ok: true; readonly config: LoggerConfig }
  | { readonly ok: false; readonly issues: readonly ConfigIssue[] }

type Fields = Record<string, unknown>
const limits = LOGGER_CONFIG_LIMITS

class InvalidConfig extends Error {
  constructor(readonly path: string, message: string) { super(message) }
}

function invalid(path: string, message: string): never { throw new InvalidConfig(path, message) }

function object(input: unknown, path: string): Fields {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) invalid(path, 'Expected an object')
  const prototype: unknown = Object.getPrototypeOf(input)
  if (prototype !== Object.prototype && prototype !== null) invalid(path, 'Expected a plain object')
  return input as Fields
}

function list(input: unknown, path: string, limit: number): readonly unknown[] {
  if (!Array.isArray(input)) invalid(path, 'Expected an array')
  if (input.length > limit) invalid(path, `Expected at most ${limit} entries`)
  return input
}

function integer(input: unknown, path: string, min: number, max: number): number {
  if (typeof input !== 'number' || !Number.isInteger(input) || input < min || input > max) {
    invalid(path, `Expected an integer from ${min} to ${max}`)
  }
  return input
}

function flag(input: unknown, path: string): boolean {
  if (typeof input !== 'boolean') invalid(path, 'Expected a boolean')
  return input
}

function name(input: unknown, path: string): string {
  if (typeof input !== 'string' || input.length > limits.nameLength || !input.trim()) {
    invalid(path, `Expected a nonempty name of at most ${limits.nameLength} characters`)
  }
  return input
}

function finite(input: unknown, path: string): number {
  if (typeof input !== 'number' || !Number.isFinite(input)) invalid(path, 'Expected a finite number')
  return input
}

function unique<K>(seen: Map<K, string>, key: K, path: string, label: string): void {
  const previous = seen.get(key)
  if (previous !== undefined) invalid(path, `Duplicate ${label}; already defined at ${previous}`)
  seen.set(key, path)
}

function validate(logger: unknown, extensions?: unknown): ConfigValidationResult {
  try {
    const raw = object(logger, '$')
    const ids = new Map<string, string>()
    const names = new Map<string, string>()
    let signalCount = 0

    function parseSignals(input: unknown, path: string, width: number): readonly CanSignal[] {
      const signals = list(input, path, limits.signalsPerGroup)
      signalCount += signals.length
      if (signalCount > limits.signals) invalid(path, `Expected at most ${limits.signals} CAN signals in total`)
      return Object.freeze(Array.from(signals, (input, i): CanSignal => {
        const p = `${path}[${i}]`
        const s = object(input, p)
        const channelName = name(s.name, `${p}.name`)
        // The bus-less pipeline has one slot per name. Reject even byte-identical CAN definitions.
        unique(names, channelName, `${p}.name`, 'CAN signal name')
        const start = integer(s.start, `${p}.start`, 0, width - 1)
        return Object.freeze({
          name: channelName,
          start,
          len: integer(s.len, `${p}.len`, 1, width - start),
          ...(s.signed !== undefined ? { signed: flag(s.signed, `${p}.signed`) } : {}),
          ...(s.big_endian !== undefined ? { big_endian: flag(s.big_endian, `${p}.big_endian`) } : {}),
          ...(s.scale !== undefined ? { scale: s.scale === null ? null : finite(s.scale, `${p}.scale`) } : {}),
          ...(s.offset !== undefined ? { offset: finite(s.offset, `${p}.offset`) } : {}),
        })
      }))
    }

    function parseDevice(input: unknown, path: string): CanDevice {
      const d = object(input, path)
      const extended = flag(d.extended, `${path}.extended`)
      const id = integer(d.id, `${path}.id`, 0, extended ? 0x1fffffff : 0x7ff)
      unique(ids, `${id}:${extended}`, `${path}.id`, 'CAN ID/extended pair (the input has no bus selector)')
      const fd = flag(d.fd, `${path}.fd`)
      const width = fd ? 64 : 8
      if (d.bus !== undefined && typeof d.bus !== 'string') invalid(`${path}.bus`, 'Expected a string')
      const p = `${path}.signals`
      const variants = object(d.signals, p)
      const keys = Object.keys(variants)
      let signals: CanDevice['signals']
      if (keys.length === 1 && keys[0] === 'Fixed') {
        signals = Object.freeze({ Fixed: parseSignals(variants.Fixed, `${p}.Fixed`, width) })
      } else if (keys.length === 1 && keys[0] === 'Muxed') {
        const mux = object(variants.Muxed, `${p}.Muxed`)
        const byte = integer(mux.byte, `${p}.Muxed.byte`, 0, width - 1)
        const values = new Map<number, string>()
        const groups = Array.from(list(mux.groups, `${p}.Muxed.groups`, limits.muxGroups), (input, i) => {
          const groupPath = `${p}.Muxed.groups[${i}]`
          const g = object(input, groupPath)
          const value = integer(g.type_val, `${groupPath}.type_val`, 0, 255)
          unique(values, value, `${groupPath}.type_val`, 'mux discriminator')
          return Object.freeze({ type_val: value, signals: parseSignals(g.signals, `${groupPath}.signals`, width) })
        })
        signals = Object.freeze({ Muxed: Object.freeze({ byte, groups: Object.freeze(groups) }) })
      } else {
        invalid(p, 'Expected exactly one supported signal variant: Fixed or Muxed')
      }
      return Object.freeze({ id, extended, fd, ...(d.bus !== undefined ? { bus: d.bus } : {}), signals })
    }

    const can = list(raw.can_devices, '$.can_devices', limits.devices)
    const extra = extensions === undefined ? [] : list(
      object(extensions, 'extensions').can_devices, 'extensions.can_devices', limits.devices - can.length,
    )
    const devices = [
      ...Array.from(can, (d, i) => parseDevice(d, `$.can_devices[${i}]`)),
      ...Array.from(extra, (d, i) => parseDevice(d, `extensions.can_devices[${i}]`)),
    ]
    const adcNames = new Map<string, string>()
    const adc = raw.adc_channels === undefined ? undefined : Object.freeze(Array.from(
      list(raw.adc_channels, '$.adc_channels', limits.adcChannels), (input, i) => {
        const path = `$.adc_channels[${i}]`
        const a = object(input, path)
        const channelName = name(a.name, `${path}.name`)
        unique(adcNames, channelName, `${path}.name`, 'ADC channel name')
        return Object.freeze({ name: channelName, channel: integer(a.channel, `${path}.channel`, 0, 255) })
      },
    ))
    return { ok: true, config: Object.freeze({ can_devices: Object.freeze(devices), ...(adc ? { adc_channels: adc } : {}) }) }
  } catch (error) {
    if (!(error instanceof InvalidConfig)) throw error
    return { ok: false, issues: Object.freeze([Object.freeze({ path: error.path, message: error.message })]) }
  }
}

/** Returns a detached, immutable decoding projection. Unrelated logger settings are ignored. */
export function validateLoggerConfig(input: unknown): ConfigValidationResult {
  return validate(input)
}

/** Append host CAN extensions; validate the combined config without allowing either source to win conflicts. */
export function composeLoggerConfig(logger: LoggerConfig, extensions?: unknown): ConfigValidationResult {
  return extensions === undefined ? validateLoggerConfig(logger) : validate(logger, extensions)
}
