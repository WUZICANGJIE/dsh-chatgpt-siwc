import { useEffect, useRef, useState, type CSSProperties, type Ref } from 'react'
import { Button, DisclosureRow, IconContextInjectionOutlineRegular, Input, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { ModelMenu } from './ModelMenu.js'
import type { Copy } from './locale.js'
import type { ClientSnapshot, ClientStatus, SiwcController } from './controller.js'

const hint: CSSProperties = {margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)'}

type ContextProps = {
  copy: Copy
  accountId: string
  status: ClientStatus
  controller: SiwcController
  busy: boolean
}

type Draft = {accountId: string; modelId: string; value: string}

export function ContextWindow(props: ContextProps) {
  const {accountId, status} = props
  // Keep only unsaved edits, scoped to signed-in accounts for this settings session.
  const [drafts, setDrafts] = useState<Draft[]>([])
  useEffect(() => {
    const signedIn = new Set(status.accounts.filter(account => account.authenticated).map(account => account.id))
    setDrafts(previous => previous.every(draft => signedIn.has(draft.accountId))
      ? previous : previous.filter(draft => signedIn.has(draft.accountId)))
  }, [status.accounts])
  function edit(modelId: string, value?: string) {
    setDrafts(previous => {
      const next = previous.filter(draft => draft.accountId !== accountId || draft.modelId !== modelId)
      if (value !== undefined) next.push({accountId, modelId, value})
      return next
    })
  }
  return <AccountContext key={accountId} {...props} drafts={drafts} edit={edit} />
}

function AccountContext({drafts, edit, ...props}: ContextProps & {
  drafts: Draft[]; edit: (modelId: string, value?: string) => void
}) {
  const {copy, accountId, status, controller, busy} = props
  const [expanded, setExpanded] = useState(false)
  const [selected, setSelected] = useState(status.models[0]?.id)
  const input = useRef<HTMLInputElement>(null)
  const model = status.models.find(item => item.id === selected) ?? status.models[0]
  if (!model && !status.contextWindowOverrides.length) return null
  const saved = model?.contextWindowOverride?.toString() ?? ''
  const draft = drafts.find(item => item.accountId === accountId && item.modelId === model?.id)
  function setValue(value: string) {
    setSelected(model.id)
    edit(model.id, value === saved ? undefined : value)
  }
  async function save(modelId: string, contextWindow: number | null) {
    if (controller.getSnapshot().pending) return
    await controller.run('setContextWindow', {accountId, modelId, contextWindow})
    if (!controller.getSnapshot().error) edit(modelId)
  }
  return <div style={{marginTop: 12}}>
    <DisclosureRow rowClassName="siwc-disclosure" icon={<IconContextInjectionOutlineRegular />} title={copy.contextWindow}
      expandable expandOnRowClick open={expanded} onToggle={() => setExpanded(value => !value)}>
      {expanded && <>
        {model && <>
          <div className="siwc-field siwc-columns">
            <label htmlFor="dsh-siwc-model">{copy.model}</label>
            <ModelMenu label={copy.model} models={status.models} model={model} disabled={busy} onSelect={setSelected} />
          </div>
          <Editor copy={copy} model={model} busy={busy} input={input} value={draft?.value ?? saved}
            setValue={setValue} save={value => save(model.id, value)} />
        </>}
        {status.contextWindowOverrides.length > 0 && <Overrides {...props} onReset={id => { void save(id, null) }}
          onSelect={id => { setSelected(id); input.current?.focus() }} />}
      </>}
    </DisclosureRow>
  </div>
}

function Overrides({copy, accountId, status, busy, controller, onSelect, onReset}: ContextProps & {
  onReset: (id: string) => void
  onSelect: (id: string) => void
}) {
  const [confirmation, setConfirmation] = useState<ClientSnapshot>()
  const snapshot = controller.getSnapshot()
  const clearing = snapshot.pending === 'clearContextWindows'
  const models = new Map(status.models.map(model => [model.id, model]))
  const label = copy.customized(status.contextWindowOverrides.length)
  return <div className="siwc-field">
    <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', minHeight: 28}}>
      <h4 style={{margin: 0, fontSize: 13, fontWeight: 500}}>{label}</h4>
      {confirmation !== snapshot && <Button className="siwc-action siwc-text-action" type="button" size="sm" variant="ghost"
        disabled={busy || status.signingIn || Boolean(snapshot.statusPending)} aria-busy={clearing}
        onClick={() => setConfirmation(snapshot)}>{clearing ? copy.resetting : copy.resetAll}</Button>}
    </div>
    {confirmation === snapshot && <div role="group" aria-label={copy.confirmReset}
      style={{display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap'}}>
      <span style={{fontSize: 13, flex: '1 1 220px'}}>{copy.resetPrompt}</span>
      <Button className="siwc-action siwc-outline" size="sm" variant="outline" autoFocus
        onClick={() => setConfirmation(undefined)}>{copy.cancel}</Button>
      <Button className="siwc-action" size="sm" onClick={() => {
        // A refresh or another action expires the prompt, even before React re-renders.
        if (controller.getSnapshot() !== confirmation) return
        setConfirmation(undefined)
        void controller.run('clearContextWindows', {accountId, expected: status.contextWindowOverrides})
      }}>{copy.confirmReset}</Button>
    </div>}
    <ul className="siwc-overrides" aria-label={label}>
      {status.contextWindowOverrides.map(({modelId, contextWindow}) => {
        const model = models.get(modelId)
        const value = contextWindow.toLocaleString(copy.language)
        return <li key={modelId}>
          {model ? <Button className="siwc-override" type="button" size="sm" variant="ghost" disabled={busy}
            onClick={() => onSelect(modelId)}>
            <span className="siwc-model-name" title={modelId}>{model.name}</span>
            <span>{value}</span>
          </Button> : <div className="siwc-override">
            <span className="siwc-missing-model">
              <span>{modelId}</span>
              <Tag tone="neutral">{copy.modelUnavailable}</Tag>
            </span>
            <span>{value}</span>
          </div>}
          <Button className="siwc-action siwc-text-action" type="button" size="sm" variant="ghost"
            aria-label={`${copy.reset} ${modelId}`} disabled={busy} onClick={() => onReset(modelId)}>
            {copy.reset}
          </Button>
        </li>
      })}
    </ul>
  </div>
}

function Editor({copy, model, busy, input, value, setValue, save}: {
  copy: Copy
  model: ClientStatus['models'][number]
  busy: boolean
  input: Ref<HTMLInputElement>
  value: string
  setValue: (value: string) => void
  save: (value: number | null) => void
}) {
  const tokens = (count?: number) => count?.toLocaleString(copy.language) ?? copy.unknown
  const trimmed = value.trim()
  const number = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN
  const valid = Number.isSafeInteger(number) && number > 0
  const aboveMaximum = valid && model.maxContextWindow !== undefined && number > model.maxContextWindow
  const invalid = trimmed.length > 0 && (!valid || aboveMaximum)
  const changed = valid && number !== model.contextWindowOverride
  return <div className="siwc-field">
    <label htmlFor="dsh-siwc-context-window">{copy.contextLabel}</label>
    <div className="siwc-columns" style={{rowGap: 12}}>
      <Input ref={input} className="siwc-input" style={{paddingInline: 0}} id="dsh-siwc-context-window" type="text" inputMode="numeric" value={value}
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
