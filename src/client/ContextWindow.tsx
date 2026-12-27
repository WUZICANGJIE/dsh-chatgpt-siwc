import { useState, type CSSProperties } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SiwcStatus } from '../api/types.js'
import type { Copy } from './locale.js'
import type { SiwcController } from './controller.js'

const hint: CSSProperties = {margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)'}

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
  return <div className="siwc-field">
    <label htmlFor="dsh-siwc-context-window">{copy.contextLabel}</label>
    <div className="siwc-columns" style={{rowGap: 12}}>
      <Input className="siwc-input" style={{paddingInline: 0}} id="dsh-siwc-context-window" type="text" inputMode="numeric" value={value}
        placeholder={model.defaultContextWindow?.toString() ?? copy.serverDefault}
        disabled={busy} aria-invalid={invalid}
        aria-describedby={invalid ? 'dsh-siwc-context-error dsh-siwc-context-details' : 'dsh-siwc-context-details'}
        onChange={event => { setValue(event.target.value) }} />
      <div className="siwc-edit-actions">
        <Button className="siwc-action siwc-outline" size="sm" variant="outline" disabled={busy || !changed || invalid}
          onClick={() => { save(number) }}>{copy.save}</Button>
        <Button className="siwc-action siwc-outline" size="sm" variant="outline" disabled={busy || model.contextWindowOverride === undefined}
          onClick={() => { save(null) }}>{copy.reset}</Button>
      </div>
    </div>
    {invalid && <p id="dsh-siwc-context-error" role="alert" style={{...hint, color: 'var(--dsw-alias-state-error-primary)'}}>{aboveMaximum
      ? copy.tooLarge(tokens(model.maxContextWindow))
      : copy.positive}</p>}
    <div id="dsh-siwc-context-details" style={{display: 'grid', gap: 4}}>
      <p style={hint}>{copy.details(tokens(model.contextWindow), tokens(model.defaultContextWindow), tokens(model.maxContextWindow))}</p>
      <p style={hint}>{copy.contextHint}</p>
    </div>
  </div>
}
