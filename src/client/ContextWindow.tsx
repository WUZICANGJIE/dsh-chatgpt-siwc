import { useState, type CSSProperties } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SiwcStatus } from '../api/types.js'
import type { Copy } from './locale.js'
import type { SiwcController } from './controller.js'

const hint: CSSProperties = {margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-text-secondary)'}
const row: CSSProperties = {display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8}

export function ContextWindow({copy, accountId, model, controller, busy}: {
  copy: Copy
  accountId: string
  model: SiwcStatus['models'][number]
  controller: SiwcController
  busy: boolean
}) {
  const [value, setValue] = useState(model.contextWindowOverride?.toString() ?? '')
  const tokens = (count?: number) => count?.toLocaleString(copy.language) ?? copy.unknown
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
    <label htmlFor="dsh-siwc-context-window">{copy.contextLabel}</label>
    <div style={row}>
      <input id="dsh-siwc-context-window" type="text" inputMode="numeric" value={value}
        placeholder={model.defaultContextWindow?.toString() ?? copy.serverDefault}
        disabled={busy} aria-invalid={invalid} aria-describedby="dsh-siwc-context-details"
        onChange={event => { setValue(event.target.value) }}
        style={{color: 'inherit', background: 'var(--dsw-alias-bg-base, transparent)',
          border: '1px solid var(--dsw-alias-border-default, color-mix(in srgb, currentColor 14%, transparent))',
          borderRadius: 6, padding: '6px 10px', font: 'inherit', flex: '1 1 200px', minWidth: 0}} />
      <Button size="sm" variant="outline" disabled={busy || !changed || invalid} onClick={() => { save(number) }}>{copy.save}</Button>
      <Button size="sm" variant="ghost" disabled={busy || model.contextWindowOverride === undefined}
        onClick={() => { save(null) }}>{copy.reset}</Button>
    </div>
    {invalid && <p role="alert" style={hint}>{aboveMaximum
      ? copy.tooLarge(tokens(model.maxContextWindow))
      : copy.positive}</p>}
    <div id="dsh-siwc-context-details" style={{display: 'grid', gap: 4}}>
      <p style={hint}>{copy.details(tokens(model.contextWindow), tokens(model.defaultContextWindow), tokens(model.maxContextWindow))}</p>
      <p style={hint}>{copy.contextHint}</p>
    </div>
  </div>
}
