import { buildLoggerCatalog, type LoggerCatalog, type LoggerChannelKind } from './config/catalog'
import type { LoggerConfig } from './config/schema'

export { ADC_GROUP } from './config/catalog'
import { RAW_DASHBOARD_MAPPINGS } from './rawMappings'
import { rawChannelUnit } from '../units'

export type { LoggerChannelKind } from './config/catalog'

export interface LoggerChannel {
  name: string
  /** Dashboard channel id: `raw:<name>`, or the dashboard field it is mapped to (e.g. `rpm`). */
  id: string
  kind: LoggerChannelKind
  group: string
  /** e.g. "CAN 0x3E8 mux 1, bytes 2–2" or "Logger ADC ch 6". */
  source: string
  unit: string
  /** Full-scale range from the signal's width, sign, and scale (ADC: 12-bit counts). */
  min: number
  max: number
  /** Set when a dashboard field already shows this channel (e.g. r_engine → rpm). */
  mappedField?: string
  /** Why it has no live data, for channels that cannot be displayed yet. */
  note?: string
}

export const RAW_CHANNEL_PREFIX = 'raw:'

const ADC_NOTE = 'Read by the logger’s own ADC and written to its SD card only; the logger never sends it on CAN, so the transmitter cannot see it. See docs/logger-channels.md for the CAN broadcast that would make it live.'
const OPAQUE_NOTE = 'Raw bytes with no scale in config.json (wider than a number can hold exactly). Shown as hex until the sensor’s byte layout is added to config.json; see docs/logger-channels.md.'

/** Display ranges that make sense on a chart where the full integer range would not. */
function displayRange(unit: string, full: { min: number; max: number }): { min: number; max: number } {
  if (unit === '%') return { min: 0, max: 100 }
  if (unit === 'rpm') return { min: 0, max: Math.min(full.max, 12000) }
  if (unit === '°C') return { min: Math.max(full.min, -20), max: Math.min(full.max, 150) }
  return full
}

export function buildLoggerChannels(configOrCatalog: LoggerConfig | LoggerCatalog): LoggerChannel[] {
  const mapped = new Map(RAW_DASHBOARD_MAPPINGS.map(m => [m.channelId, m.field as string]))
  const catalog = 'can_devices' in configOrCatalog ? buildLoggerCatalog(configOrCatalog) : configOrCatalog
  return catalog.entries.map(c => {
    const numeric = c.kind === 'numeric'
    const unit = c.kind === 'not-transmitted' ? '' : rawChannelUnit(c.name)
    const field = numeric ? mapped.get(c.name) : undefined
    return {
      ...c,
      id: field ?? RAW_CHANNEL_PREFIX + c.name,
      unit,
      ...(numeric ? displayRange(unit, { min: c.min, max: c.max }) : { note: c.kind === 'opaque' ? OPAQUE_NOTE : ADC_NOTE }),
      ...(field ? { mappedField: field } : {}),
    }
  })
}

/** The slot order and metadata shared by all raw samples written with one config. */
export interface LoggerChannelLayout {
  readonly channels: readonly LoggerChannel[]
  readonly byName: Readonly<Record<string, LoggerChannel | undefined>>
  readonly index: Readonly<Record<string, number | undefined>>
}

export function createLoggerChannelLayout(configOrCatalog: LoggerConfig | LoggerCatalog): LoggerChannelLayout {
  const channels = buildLoggerChannels(configOrCatalog)
  const byName: Record<string, LoggerChannel> = Object.create(null)
  const index: Record<string, number> = Object.create(null)
  channels.forEach((c, slot) => { byName[c.name] = c; index[c.name] = slot })
  return { channels, byName, index }
}

/** No logger channels exist until the host supplies a catalog. */
export const STATIC_LOGGER_LAYOUT: LoggerChannelLayout = Object.freeze({
  channels: Object.freeze([]),
  byName: Object.freeze(Object.create(null)),
  index: Object.freeze(Object.create(null)),
})

/** NaN = no sample. Keeping the shared layout on the buffer preserves it through frame spreads. */
export type RawChannelValues = Float64Array & { readonly layout?: LoggerChannelLayout }

export function rawChannelValue(raw: RawChannelValues | undefined, name: string): number {
  const slot = raw?.layout?.index[name]
  return slot === undefined ? NaN : raw?.[slot] ?? NaN
}

/** Decode Frame.raw back to name → value (finite values only). */
export function rawValues(raw: RawChannelValues | undefined): Record<string, number> {
  if (!raw?.layout) return {}
  return Object.fromEntries(raw.layout.channels.flatMap((c, slot) =>
    Number.isFinite(raw[slot]) ? [[c.name, raw[slot]]] : [],
  ))
}
