import { createContext, useContext } from 'react'
import { CHANNELS, DASHBOARD_CHANNEL_MAP, buildLoggerChannelDefs, type ChannelDef } from './simulation'
import { createLoggerChannelLayout, STATIC_LOGGER_LAYOUT, type LoggerChannelLayout } from './raw/loggerChannels'
import type { LoggerCatalog } from './raw/config/catalog'
import type { LoggerConfig } from './raw/config/schema'

export interface ChannelRegistry {
  readonly rawLayout: LoggerChannelLayout
  readonly loggerChannelDefs: readonly ChannelDef[]
  readonly allChannels: readonly ChannelDef[]
  readonly channelMap: Readonly<Record<string, ChannelDef | undefined>>
}

export const STATIC_CHANNEL_REGISTRY: ChannelRegistry = {
  rawLayout: STATIC_LOGGER_LAYOUT,
  loggerChannelDefs: [],
  allChannels: CHANNELS,
  channelMap: DASHBOARD_CHANNEL_MAP,
}

/** Pass the shared runtime catalog or the composed config used by the decoder. */
export function createChannelRegistry(configOrCatalog: LoggerConfig | LoggerCatalog): ChannelRegistry {
  const rawLayout = createLoggerChannelLayout(configOrCatalog)
  const loggerChannelDefs = buildLoggerChannelDefs(rawLayout)
  const allChannels = [...CHANNELS, ...loggerChannelDefs]
  const channelMap: Record<string, ChannelDef> = Object.create(null)
  for (const def of allChannels) channelMap[def.id] = def
  return { rawLayout, loggerChannelDefs, allChannels, channelMap }
}

export const ChannelRegistryContext = createContext<ChannelRegistry>(STATIC_CHANNEL_REGISTRY)

export function useChannelRegistry(): ChannelRegistry {
  return useContext(ChannelRegistryContext)
}
