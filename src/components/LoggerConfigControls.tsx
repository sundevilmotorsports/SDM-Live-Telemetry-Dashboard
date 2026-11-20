import { useId, useState } from 'react'
import type { CSSProperties } from 'react'
import { MONO } from '../telemetry/simulation'
import { useLoggerConfig } from '../telemetry/raw/LoggerConfigContext'
import type { ConfigActionOptions, ConfigSource } from '../telemetry/raw/config/store'

const textStyle: CSSProperties = { fontFamily: MONO, fontSize: 9, color: '#b6b6b6', lineHeight: 1.5 }
const headingStyle: CSSProperties = { color: '#ccc', letterSpacing: '0.1em' }
const inputStyle: CSSProperties = { backgroundColor: '#1a1a1a', border: '1px solid #2e2e2e', borderRadius: 3, padding: '4px 6px' }
const buttonStyle: CSSProperties = { ...inputStyle, color: '#8ab5ff', alignSelf: 'flex-start' }

export function loggerConfigSourceLabel(source: ConfigSource): string {
  switch (source.kind) {
    case 'github': return `GitHub · ${source.url}`
    case 'file': return `Local file · ${source.filename}`
    case 'paste': return 'Pasted JSON'
  }
}

export default function LoggerConfigControls({ confirmReset }: { confirmReset: NonNullable<ConfigActionOptions['confirmReset']> }) {
  const { store, snapshot } = useLoggerConfig()
  const { runtime, pending, error, replacementError, status } = snapshot
  const [text, setText] = useState('')
  const id = useId()
  const busy = pending !== null
  const blocked = status === 'blocked'
  const options = { confirmReset }

  return (
    <section aria-labelledby={`${id}-heading`} className="flex flex-col gap-2 rounded p-2" style={{ ...textStyle, backgroundColor: '#0c0c0c', border: '1px solid #222' }}>
      <h3 id={`${id}-heading`} style={headingStyle}>LOGGER CONFIG</h3>
      <div className="break-all">
        {runtime ? <>
          <div>Active source: {loggerConfigSourceLabel(runtime.source)}</div>
          <div title={runtime.source.loggerConfigHash ?? undefined}>Logger-config hash: {runtime.source.loggerConfigHash?.slice(0, 8) ?? 'unavailable'}</div>
          <div>{runtime.catalog.slotCount} channels · {runtime.decoderConfig.can_devices.length} CAN devices (including dashboard extensions)</div>
        </> : 'No active logger config.'}
      </div>
      <p style={{ color: '#e8b65b' }}>Use the config that matches the logger firmware and recording session. A mismatch can silently decode CAN data incorrectly. Applying a config clears local raw samples and history so the session can be read again.</p>
      {pending && <div role="status" className="break-all">
        {pending.action === 'reset' ? 'Resetting raw telemetry' : pending.action === 'replace' ? 'Preparing replacement config' : 'Loading logger config'}: {loggerConfigSourceLabel(pending.source)}…
      </div>}
      {(blocked || error || replacementError) && <div role="alert" className="flex flex-col gap-1" style={{ color: '#ff9966', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {blocked && <span>Raw telemetry is blocked. Retry the reset or apply another config.</span>}
        {error && <span>{error.message}</span>}
        {replacementError && <span>{runtime ? 'Replacement failed; the active config is unchanged. ' : 'Config operation failed. '}{replacementError.message}</span>}
      </div>}
      <fieldset className="flex min-w-0 flex-col gap-2">
        {blocked && <>
          <button type="button" disabled={busy} style={buttonStyle} onClick={() => { void store.resetRawTelemetry() }}>Reset raw telemetry</button>
          <button type="button" style={buttonStyle} onClick={() => window.location.reload()}>Reload page</button>
        </>}
        <button type="button" disabled={busy} style={buttonStyle} onClick={() => { void store.loadGitHubConfig(options) }}>{status === 'error' ? 'Retry GitHub fetch' : 'Use GitHub config'}</button>
        <label className="flex flex-col gap-1">
          Upload logger config JSON (this page only)
          <input type="file" accept=".json,application/json" style={inputStyle} onChange={e => {
            const file = e.currentTarget.files?.[0]
            e.currentTarget.value = ''
            if (file) void store.applyFile(file, options)
          }} />
        </label>
        <label className="flex flex-col gap-1">
          Paste logger config JSON (this page only)
          <textarea rows={4} spellCheck={false} value={text} onChange={e => setText(e.target.value)} style={inputStyle} />
        </label>
        <button type="button" style={buttonStyle} className="disabled:opacity-50" disabled={!text.trim()} onClick={() => { void store.applyText(text, options) }}>Apply pasted config</button>
      </fieldset>
    </section>
  )
}
