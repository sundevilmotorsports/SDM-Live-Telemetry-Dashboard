import type { CanSignal, LoggerConfig } from './schema'

export type LoggerChannelKind = 'numeric' | 'opaque' | 'not-transmitted'

export interface LoggerChannel {
  readonly name: string
  readonly kind: LoggerChannelKind
  readonly group: string
  readonly source: string
  readonly min: number
  readonly max: number
  readonly note?: string
}

export interface LoggerCatalog {
  readonly entries: readonly LoggerChannel[]
  readonly names: readonly string[]
  readonly byName: Readonly<Partial<Record<string, LoggerChannel>>>
  readonly indexByName: Readonly<Partial<Record<string, number>>>
  readonly slotCount: number
}

const GROUPS: readonly (readonly [number, number, string])[] = [
  [0x100, 0x101, 'Fuel Flow'],
  [0x102, 0x102, 'Temperatures'],
  [0x35f, 0x35f, 'Aero'],
  [0x360, 0x361, 'IMU'],
  [0x370, 0x3a2, 'Wheels & Tyres'],
  [0x3b0, 0x3b0, 'Pots (0x3B0)'],
  [0x3e8, 0x3eb, 'Engine (ECU)'],
  [0x3ec, 0x3ec, 'IMU'],
  [0x4e2, 0x4e5, 'Strain Gauges'],
]

export const ADC_GROUP = 'Logger ADC'
const ADC_NOTE = 'Read by the logger’s ADC and logged locally; not transmitted on CAN.'
const OPAQUE_NOTE = 'Unscaled raw bytes wider than a safely representable integer; retained as hex.'

function hex(id: number): string { return `0x${id.toString(16).toUpperCase()}` }

function signalRange(signal: CanSignal): Pick<LoggerChannel, 'kind' | 'min' | 'max' | 'note'> {
  const { scale, len } = signal
  if (scale == null) {
    if (len > 6) return { kind: 'opaque', min: 0, max: 0, note: OPAQUE_NOTE }
    return { kind: 'numeric', min: 0, max: 2 ** (len * 8) - 1 }
  }
  // The decoder pads/truncates scaled integers to 1/2/4/8 bytes, and casts 64-bit values to signed.
  const width = [1, 2, 4].includes(len) ? len : 8
  const significant = Math.min(width, len)
  const signed = (signal.signed || width === 8) && (significant === width || signal.big_endian)
  const low = signed ? -(2 ** (significant * 8 - 1)) : 0
  const high = signed ? -low - 1 : 2 ** (significant * 8) - 1
  const padding = signal.big_endian ? 2 ** ((width - significant) * 8) : 1
  const offset = signal.offset ?? 0
  // Full-scale metadata (before the decoder's safe-integer and f32 checks); not a chart display range.
  const a = scale * (low * padding - offset)
  const b = scale * (high * padding - offset)
  return { kind: 'numeric', min: Math.min(a, b), max: Math.max(a, b) }
}

/** Catalog order is CAN device, mux group, signal order, then ADC inputs not present on CAN. */
export function buildLoggerCatalog(config: LoggerConfig): LoggerCatalog {
  const entries: LoggerChannel[] = []
  const byName: Partial<Record<string, LoggerChannel>> = Object.create(null)
  const indexByName: Partial<Record<string, number>> = Object.create(null)
  function add(channel: LoggerChannel) {
    if (byName[channel.name]) throw new Error(`Duplicate catalog entry: ${channel.name}`)
    indexByName[channel.name] = entries.length
    byName[channel.name] = Object.freeze(channel)
    entries.push(channel)
  }

  for (const device of config.can_devices) {
    const id = hex(device.id)
    const group = GROUPS.find(([lo, hi]) => device.id >= lo && device.id <= hi)?.[2] ?? `CAN ${id}`
    const variants = 'Fixed' in device.signals
      ? [{ label: '', signals: device.signals.Fixed }]
      : device.signals.Muxed.groups.map(g => ({ label: ` mux ${g.type_val}`, signals: g.signals }))
    for (const { label, signals } of variants) {
      for (const signal of signals) {
        add({ name: signal.name, group, ...signalRange(signal),
          source: `CAN ${id}${device.extended ? ' (ext)' : ''}${label}, bytes ${signal.start}–${signal.start + signal.len - 1}` })
      }
    }
  }
  for (const adc of config.adc_channels ?? []) {
    // A CAN broadcast of the same name makes this ADC input live (including host extensions).
    if (byName[adc.name]) continue
    add({ name: adc.name, kind: 'not-transmitted', group: ADC_GROUP,
      source: `Logger ADC ch ${adc.channel}`, min: 0, max: 4095, note: ADC_NOTE })
  }
  return Object.freeze({ entries: Object.freeze(entries), names: Object.freeze(entries.map(c => c.name)),
    byName: Object.freeze(byName), indexByName: Object.freeze(indexByName), slotCount: entries.length })
}
