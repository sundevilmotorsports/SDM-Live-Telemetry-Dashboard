import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ChannelRegistryContext, createChannelRegistry, STATIC_CHANNEL_REGISTRY, type ChannelRegistry } from '../channelRegistry'
import { LoggerConfigStore, type LoggerConfigSnapshot } from './config'
import extensions from './canExtensions.json'

function createOwner() {
  let reset: (() => void) | undefined
  const store = new LoggerConfigStore<ChannelRegistry>({
    extensions,
    prepare: candidate => createChannelRegistry(candidate.catalog),
    beforeActivate: () => reset?.(),
  })
  return {
    store,
    registerReset(callback: () => void) {
      reset = callback
      return () => { if (reset === callback) reset = undefined }
    },
  }
}

type LoggerConfigContextValue = ReturnType<typeof createOwner> & { snapshot: LoggerConfigSnapshot<ChannelRegistry> }
const LoggerConfigContext = createContext<LoggerConfigContextValue | null>(null)

export function LoggerConfigProvider({ children }: { children: ReactNode }) {
  const [owner] = useState(createOwner)
  const snapshot = useSyncExternalStore(owner.store.subscribe, owner.store.getSnapshot)
  useEffect(() => { void owner.store.ensureLoaded() }, [owner])
  return (
    <LoggerConfigContext.Provider value={{ ...owner, snapshot }}>
      <ChannelRegistryContext.Provider value={snapshot.runtime?.mapping ?? STATIC_CHANNEL_REGISTRY}>
        {children}
      </ChannelRegistryContext.Provider>
    </LoggerConfigContext.Provider>
  )
}

export function useLoggerConfig(): LoggerConfigContextValue {
  const value = useContext(LoggerConfigContext)
  if (!value) throw new Error('LoggerConfigProvider is required')
  return value
}
