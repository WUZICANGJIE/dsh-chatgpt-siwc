import { useState, type CSSProperties } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SiwcStatus } from '../api/types.js'
import type { SiwcController } from './controller.js'

const hint: CSSProperties = {margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-text-secondary)'}
const row: CSSProperties = {display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8}

export function ContextWindow({accountId, model, controller, busy}: {
  accountId: string
  model: SiwcStatus['models'][number]
  controller: SiwcController
  busy: boolean
}) {
  const [value, setValue] = useState(model.contextWindowOverride?.toString() ?? '')
  const trimmed = value.trim()
  const number = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN
  const valid = Number.isSafeInteger(number) && number > 0
  const aboveMaximum = valid && model.maxContextWindow !== undefined && number > model.maxContextWindow
  const invalid = trimmed.length > 0 && (!valid || aboveMaximum)
  const changed = valid && number !== model.contextWindowOverride
  const save = (contextWindow: number | null) => {
    void controller.run('setContextWindow', {accountId, modelId: model.id, contextWindow})
  }
  return <div style={{display: 'grid', gap: 10, margin: '16px 0'}}>
    <label htmlFor="dsh-siwc-context-window">Context window (tokens)</label>
    <div style={row}>
      <input id="dsh-siwc-context-window" type="text" inputMode="numeric" value={value}
        placeholder={model.defaultContextWindow?.toString() ?? 'Server default'}
        disabled={busy} aria-invalid={invalid} aria-describedby="dsh-siwc-context-details"
        onChange={event => { setValue(event.target.value) }}
        style={{color: 'inherit', background: 'var(--dsw-alias-bg-base, transparent)',
          border: '1px solid var(--dsw-alias-border-default, color-mix(in srgb, currentColor 14%, transparent))',
          borderRadius: 6, padding: '6px 10px', font: 'inherit', flex: '1 1 200px', minWidth: 0}} />
      <Button size="sm" variant="outline" disabled={busy || !changed || invalid} onClick={() => { save(number) }}>Save</Button>
      <Button size="sm" variant="ghost" disabled={busy || model.contextWindowOverride === undefined}
        onClick={() => { save(null) }}>Reset</Button>
    </div>
    {invalid && <p role="alert" style={hint}>{aboveMaximum
      ? `Enter at most ${model.maxContextWindow!.toLocaleString()} tokens.`
      : 'Enter a positive whole number.'}</p>}
    <div id="dsh-siwc-context-details" style={{display: 'grid', gap: 4}}>
      <p style={hint}>Current: {tokens(model.contextWindow)} · Default: {tokens(model.defaultContextWindow)} · Max: {tokens(model.maxContextWindow)}</p>
      <p style={hint}>Applies to future requests and automatic compaction. The server determines the actual limit.</p>
    </div>
  </div>
}

function tokens(value?: number): string { return value === undefined ? 'Unknown' : value.toLocaleString() }
