import { describe, expect, it } from 'vitest'
import fixture from './config/__fixtures__/loggerConfig.json'
import { buildLoggerCatalog } from './config/catalog'
import { testLoggerConfig } from './loggerChannels.testFixture'
import { buildLoggerChannels, rawValues } from './loggerChannels'
import { createChannelRegistry, STATIC_CHANNEL_REGISTRY } from '../channelRegistry'
import { emptyFrame } from '../live/mapToFrame'

const catalog = buildLoggerCatalog(testLoggerConfig)
const { rawLayout, channelMap, loggerChannelDefs } = createChannelRegistry(catalog)
const { channels, byName, index } = rawLayout

function configNames(): string[] {
  const names: string[] = []
  for (const d of fixture.can_devices) {
    const s = d.signals as { Fixed?: { name: string }[]; Muxed?: { groups: { signals: { name: string }[] }[] } }
    for (const sig of s.Fixed ?? s.Muxed!.groups.flatMap(g => g.signals)) names.push(sig.name)
  }
  return [...names, ...fixture.adc_channels.map(a => a.name)]
}

describe('logger channel catalog', () => {
  it('starts with dashboard channels only and never assigns names to untagged raw slots', () => {
    expect(STATIC_CHANNEL_REGISTRY.rawLayout.channels).toEqual([])
    expect(STATIC_CHANNEL_REGISTRY.loggerChannelDefs).toEqual([])
    expect(STATIC_CHANNEL_REGISTRY.channelMap.rpm).toBeDefined()
    expect(STATIC_CHANNEL_REGISTRY.channelMap['raw:t_MAT']).toBeUndefined()
    const raw = new Float64Array(catalog.slotCount).fill(42)
    expect(rawValues(raw)).toEqual({})
    expect(channelMap['raw:t_MAT']?.get({ ...emptyFrame(), raw })).toBeNaN()
  })

  it('covers every channel in config.json exactly once', () => {
    expect(channels.map(c => c.name).sort()).toEqual([...new Set(configNames())].sort())
    expect(channels).toHaveLength(80)
  })

  it('every channel is displayable: chartable, shown by a dashboard field, or listed with a reason', () => {
    for (const c of channels) {
      if (c.mappedField) expect(channelMap[c.mappedField]).toBeDefined()
      else if (c.kind === 'opaque') expect(c.note).toMatch(/hex/)
      else expect(channelMap[c.id]).toBeDefined()
      if (c.kind === 'not-transmitted') expect(c.note).toMatch(/never sends it on CAN/)
    }
  })

  it('classifies the known cases', () => {
    expect(byName.r_engine).toMatchObject({ id: 'rpm', mappedField: 'rpm', kind: 'numeric', group: 'Engine (ECU)' })
    expect(byName.t_MAT).toMatchObject({ id: 'raw:t_MAT', kind: 'numeric', unit: '°C', source: 'CAN 0x3EB mux 0, bytes 5–5' })
    expect(byName.FLT_TTA).toMatchObject({ kind: 'opaque', group: 'Wheels & Tyres' })
    expect(byName.l_FL_damper).toMatchObject({ id: 'raw:l_FL_damper', kind: 'not-transmitted', group: 'Logger ADC', min: 0, max: 4095 })
    expect(byName.FL_SG).toMatchObject({ group: 'Strain Gauges', min: -32768, max: 32767 })
    expect(byName.rate_lpm_1).toMatchObject({ unit: 'L/min', min: 0 })
    expect(byName.rate_lpm_1?.max).toBeCloseTo(655.35, 6)
    expect(byName['%_TPS']).toMatchObject({ mappedField: 'throttle', min: 0, max: 100 })
  })

  it('an ADC input that the logger starts broadcasting on CAN becomes a live CAN channel automatically', () => {
    const config = {
      can_devices: [{ id: 0x500, extended: false, fd: false, signals: { Fixed: [{ name: 'l_FL_damper', start: 0, len: 2, big_endian: true }] } }],
      adc_channels: [{ name: 'l_FL_damper', channel: 6 }, { name: 'Steering', channel: 7 }],
    }
    const channels = buildLoggerChannels(config)
    expect(channels.find(c => c.name === 'l_FL_damper')).toMatchObject({ kind: 'numeric', source: 'CAN 0x500, bytes 0–1' })
    expect(channels.find(c => c.name === 'Steering')).toMatchObject({ kind: 'not-transmitted' })
  })

  it('chart getters read the raw map and are NaN without data', () => {
    const def = loggerChannelDefs.find(d => d.id === 'raw:t_MAT')!
    const raw = Object.assign(new Float64Array(catalog.slotCount).fill(NaN), { layout: rawLayout })
    raw[index.t_MAT!] = 41
    expect(def.get({ ...emptyFrame(), raw })).toBe(41)
    expect(rawValues(raw)).toEqual({ t_MAT: 41 })
    expect(def.get(emptyFrame())).toBeNaN()
    expect(loggerChannelDefs.some(d => d.id === 'raw:r_engine')).toBe(false) // shown as rpm instead
  })
})
