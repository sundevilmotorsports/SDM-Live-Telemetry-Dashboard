import { describe, expect, it } from 'vitest'
import fixture from './__fixtures__/loggerConfig.json'
import { buildLoggerCatalog, composeLoggerConfig, LOGGER_CONFIG_LIMITS, validateLoggerConfig } from './index'

const signal = { name: 'speed', start: 0, len: 2, scale: -2, offset: 1 }
const device = { id: 0x3e8, extended: false, fd: false, signals: { Fixed: [signal] } }
const config = { can_devices: [device], adc_channels: [{ name: 'ADC', channel: 1 }] }
const fixed = (fields: Record<string, unknown>) => ({ can_devices: [{ ...device, signals: { Fixed: [{ ...signal, ...fields }] } }] })
const muxed = (byte: unknown, values: unknown[]) => ({ can_devices: [{ ...device, signals: { Muxed: { byte,
  groups: values.map(type_val => ({ type_val, signals: [] })),
} } }] })

function validated(input: unknown) {
  const result = validateLoggerConfig(input)
  if (!result.ok) throw new Error(JSON.stringify(result.issues))
  return result.config
}

describe('logger schema', () => {
  it('accepts the upstream fixture with fixed, muxed, and ADC signals', () => {
    const catalog = buildLoggerCatalog(validated(fixture))
    expect(catalog.slotCount).toBe(80)
    expect(catalog.byName.r_engine).toMatchObject({ kind: 'numeric', group: 'Engine (ECU)', source: expect.stringContaining('mux') })
    expect(catalog.byName.Steering).toMatchObject({ kind: 'not-transmitted', min: 0, max: 4095 })
    expect(catalog.entries.some(channel => channel.kind === 'opaque')).toBe(true)
  })

  it('ignores unrelated settings and preserves missing, null and zero scale', () => {
    const input = fixed({ scale: null, signed: false, big_endian: false })
    const result = validated({ ...input, otherSettings: { enabled: true } })
    expect(result.can_devices[0]?.signals).toEqual({ Fixed: [{ ...signal, scale: null, signed: false, big_endian: false }] })
    expect(validated(fixed({ scale: undefined })).can_devices[0]?.signals).toEqual({ Fixed: [{ name: 'speed', start: 0, len: 2, offset: 1 }] })
    expect(buildLoggerCatalog(validated(fixed({ scale: 0 }))).entries[0]?.max).toBe(0)
    expect(Object.isFrozen(result.can_devices[0]?.signals)).toBe(true)
  })

  it.each<[unknown, string]>([
    [null, '$'], [{}, '$.can_devices'],
    [{ can_devices: [{ ...device, id: 0x800 }] }, '$.can_devices[0].id'],
    [{ can_devices: [{ ...device, id: 0x20000000, extended: true }] }, '$.can_devices[0].id'],
    [{ can_devices: [{ ...device, extended: 0 }] }, '$.can_devices[0].extended'],
    [{ can_devices: [{ ...device, fd: null }] }, '$.can_devices[0].fd'],
    [{ can_devices: [{ ...device, signals: { Fixed: [], Muxed: {} } }] }, '$.can_devices[0].signals'],
    [{ can_devices: [{ ...device, signals: { Other: [] } }] }, '$.can_devices[0].signals'],
    [muxed(8, []), '$.can_devices[0].signals.Muxed.byte'],
    [muxed(2, [-1]), '$.can_devices[0].signals.Muxed.groups[0].type_val'],
    [muxed(2, [3, 3]), '$.can_devices[0].signals.Muxed.groups[1].type_val'],
    [fixed({ name: ' ' }), '$.can_devices[0].signals.Fixed[0].name'],
    [fixed({ start: -1 }), '$.can_devices[0].signals.Fixed[0].start'],
    [fixed({ start: 7, len: 2 }), '$.can_devices[0].signals.Fixed[0].len'],
    [fixed({ scale: Infinity }), '$.can_devices[0].signals.Fixed[0].scale'],
    [fixed({ offset: null }), '$.can_devices[0].signals.Fixed[0].offset'],
    [fixed({ signed: 1 }), '$.can_devices[0].signals.Fixed[0].signed'],
    [fixed({ big_endian: 'yes' }), '$.can_devices[0].signals.Fixed[0].big_endian'],
    [{ ...config, adc_channels: {} }, '$.adc_channels'],
    [{ ...config, adc_channels: [{ name: 'ADC', channel: -1 }] }, '$.adc_channels[0].channel'],
    [{ ...config, can_devices: [device, { ...device, bus: 'other' }] }, '$.can_devices[1].id'],
    [{ ...config, can_devices: [device, { ...device, id: 2 }] }, '$.can_devices[1].signals.Fixed[0].name'],
    [{ can_devices: Array(LOGGER_CONFIG_LIMITS.devices + 1).fill(device) }, '$.can_devices'],
  ])('rejects malformed or ambiguous input at its field path %#', (input, path) => {
    expect(validateLoggerConfig(input)).toMatchObject({ ok: false, issues: [{ path, message: expect.any(String) }] })
  })

  it('checks classic and FD bounds and permits equal IDs with different extended flags', () => {
    expect(validateLoggerConfig({ can_devices: [device, { ...device, extended: true, fd: true,
      signals: { Fixed: [{ name: 'tail', start: 63, len: 1 }] },
    }] }).ok).toBe(true)
  })

  it('rejects extension conflicts and gives a CAN broadcast priority over same-name ADC metadata', () => {
    const logger = validated(config)
    expect(composeLoggerConfig(logger, { can_devices: [device] })).toMatchObject({ ok: false,
      issues: [{ path: 'extensions.can_devices[0].id', message: expect.stringContaining('$.can_devices[0].id') }],
    })
    const extension = { ...device, id: 2, signals: { Fixed: [{ ...signal, name: 'ADC' }] } }
    const composed = composeLoggerConfig(logger, { can_devices: [extension] })
    expect(composed.ok).toBe(true)
    if (!composed.ok) return
    expect(buildLoggerCatalog(composed.config).byName.ADC).toMatchObject({ kind: 'numeric', min: -131068, max: 2 })
    expect(buildLoggerCatalog(logger).byName.ADC?.kind).toBe('not-transmitted')
  })

  it('provides consistent immutable slots after channel reorder, removal and addition', () => {
    const first = buildLoggerCatalog(validated(config))
    const second = buildLoggerCatalog(validated({ can_devices: [{ ...device,
      signals: { Fixed: [{ ...signal, name: '__proto__' }, signal] },
    }] }))
    expect(first.names).toEqual(['speed', 'ADC'])
    expect(second.names).toEqual(['__proto__', 'speed'])
    expect(second.indexByName.speed).toBe(1)
    expect(second.indexByName.ADC).toBeUndefined()
    expect(second.byName['__proto__']).toBe(second.entries[0])
    expect(Object.isFrozen(second.entries[0])).toBe(true)
    expect(Object.isFrozen(second.indexByName)).toBe(true)
  })
})
