import { useEffect, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import {
  Button, DisclosureRow, IconContextInjectionOutlineRegular,
  IconSettingsOutlineRegular, Switch, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientStatus, SiwcController } from './controller.js'
import type { Copy, settingsLocale } from './locale.js'
import { ContextWindow } from './ContextWindow.js'
import { ModelMenu } from './ModelMenu.js'

const secondary = 'var(--dsw-alias-label-secondary)'
const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const spread: CSSProperties = { ...row, justifyContent: 'space-between', columnGap: 20 }
const hint: CSSProperties = { margin: 0, color: secondary, fontSize: 12, lineHeight: 1.6 }

const styles = `
  .siwc-settings {
    container: siwc / inline-size;
    --siwc-slot: 144px;
    --siwc-button: 80px;
    --siwc-gap: 16px;
    --siwc-pair: calc(2 * var(--siwc-button) + var(--siwc-gap));
    color: var(--dsw-alias-label-primary);
    font-size: 14px;
    line-height: 1.5;
    width: 100%;
    min-width: 0;
    max-width: 720px;
  }
  .siwc-settings:lang(zh) { --siwc-slot: 104px; --siwc-button: 56px; }
  .siwc-settings .siwc-disclosure { min-height: 32px; }
  .siwc-settings .siwc-action {
    border-radius: var(--dsw-radius-lg, 16px);
    max-width: 100%;
    text-align: center;
  }
  .siwc-account-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px var(--siwc-gap);
    max-width: 100%;
    margin-inline-start: auto;
  }
  .siwc-account-actions .siwc-outline { min-width: var(--siwc-button); }
  /* Align with Save/Reset without making the whole column clickable. */
  .siwc-account-actions > span {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: var(--siwc-button);
    justify-items: end;
    gap: var(--siwc-gap);
  }
  .siwc-settings .siwc-text-action {
    border-inline: 0;
    padding-inline: 6px;
    margin-inline-end: -6px;
    justify-content: center;
    white-space: nowrap;
  }
  .siwc-account-actions .siwc-text-action { max-width: none; }
  .siwc-settings .siwc-refresh { margin-inline-start: auto; }
  .siwc-settings .siwc-slot { min-width: min(100%, var(--siwc-slot)); }
  .siwc-settings .siwc-add { height: auto; min-height: 34px; font-size: 13px; }
  /* Paint the native transparent border instead of a second, inset stroke. */
  .siwc-settings .siwc-outline {
    border-color: var(--dsh-button-outline-color, var(--dsw-alias-border-l3));
    box-shadow: none;
  }
  .siwc-settings .siwc-field {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    row-gap: 6px;
    margin-top: 16px;
  }
  .siwc-settings .siwc-field > label { font-size: 13px; line-height: 20px; font-weight: 500; }
  .siwc-settings .siwc-columns {
    display: grid;
    grid-template-columns: minmax(0, 1fr) var(--siwc-pair);
    column-gap: 12px;
  }
  .siwc-settings .siwc-model-field {
    grid-column: 1;
    min-width: 0;
  }
  .siwc-settings .siwc-model, .siwc-settings .siwc-input {
    box-sizing: border-box;
    min-width: 0;
    width: 100%;
    height: 34px;
    border-radius: var(--dsw-radius-lg, 16px);
  }
  .siwc-settings .siwc-model {
    color: inherit;
    background: var(--dsw-alias-bg-layer-1);
    border: 1px solid var(--dsw-alias-border-l4);
    box-shadow: none;
    justify-content: space-between;
    /* The 16px chevron has 3px of whitespace after the visible stroke. */
    padding-inline: 11px 8px;
    font: inherit;
  }
  .siwc-model-name {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    text-align: left;
  }
  .siwc-model-chevron {
    color: var(--dsw-alias-label-secondary);
    pointer-events: none;
    flex: none;
  }
  .siwc-model-options {
    max-height: min(238px, 45vh);
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  .siwc-model-options > button {
    width: 100%;
    height: 34px;
    justify-content: space-between;
    padding-inline: 10px;
    font-size: 14px;
  }
  .siwc-model-options svg { flex: none; pointer-events: none; }
  @media (forced-colors: active) {
    .siwc-settings .siwc-model, .siwc-settings .siwc-outline { border-color: ButtonText; }
    .siwc-model-options > button:focus-visible { outline: 2px solid Highlight; outline-offset: -2px; }
  }
  .siwc-settings .siwc-input { padding-inline: 10px; }
  .siwc-settings .siwc-edit-actions {
    display: grid;
    grid-template-columns: repeat(2, var(--siwc-button));
    gap: var(--siwc-gap);
    justify-content: end;
  }
  .siwc-edit-actions .siwc-action { height: 34px; font-size: 13px; padding: 0 6px; }
  @container siwc (max-width: 400px) {
    .siwc-settings .siwc-columns { grid-template-columns: minmax(0, 1fr); }
  }
`

export function Settings({ controller, locale }: { controller: SiwcController; locale: ReturnType<typeof settingsLocale> }) {
  const copy = useSyncExternalStore(locale.subscribe, locale.getSnapshot)
  const { status, pending, error, statusPending, modelsPending, modelsError } = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  useEffect(() => {
    let loaded = false
    const loadModels = () => {
      const current = controller.getSnapshot()
      if (loaded || !current.status || current.pending || current.modelsPending) return
      loaded = true
      if (current.status.authenticated && current.status.planEnabled && !current.status.models.length) void controller.run('refreshModels')
    }
    const unsubscribe = controller.subscribe(loadModels)
    void controller.run('status').then(loadModels)
    return unsubscribe
  }, [controller])
  const [advanced, setAdvanced] = useState(false)
  const busy = Boolean(pending)
  const message = (error ?? status?.error)?.[copy.language]
  if (!status) return <div role="status" lang={copy.language} style={{ ...row, fontSize: 14 }}>
    {message ?? copy.checking}
    {error && <Button size="sm" style={{ borderRadius: 'var(--dsw-radius-lg, 16px)' }}
      onClick={() => { void controller.run('status') }}>{copy.retry}</Button>}
  </div>
  return (
    <div className="siwc-settings" lang={copy.language} aria-label={copy.connection} aria-busy={busy}>
      <style>{styles}</style>
      {message && <p role="alert" style={{ margin: '0 0 20px', overflowWrap: 'anywhere' }}>{message}</p>}
      <Accounts copy={copy} status={status} controller={controller} busy={busy} refreshing={statusPending} />
      {status.planEnabled && <Models copy={copy} key={status.activeAccountId} status={status} controller={controller} busy={busy} loading={modelsPending} error={modelsError?.[copy.language]} />}
      {status.authenticated && <div>
        <DisclosureRow rowClassName="siwc-disclosure" icon={<IconSettingsOutlineRegular />} title={copy.advanced} expandable expandOnRowClick
          open={advanced} onToggle={() => setAdvanced(value => !value)}>
          <div style={{ ...spread, alignItems: 'flex-start', marginTop: 16 }}>
            <div style={{ flex: '1 1 260px' }}>
              <span>{copy.background}</span>
              <p style={{ ...hint, marginTop: 4 }}>{copy.example}</p>
            </div>
            <Switch checked={status.allowBackground} label={copy.backgroundLabel} disabled={busy || !status.planEnabled}
              onChange={allowed => { void controller.run('setBackgroundAllowed', allowed) }} />
          </div>
        </DisclosureRow>
      </div>}
    </div>
  )
}

function Accounts({ copy, status, controller, busy, refreshing }: { copy: Copy; status: ClientStatus; controller: SiwcController; busy: boolean; refreshing?: boolean }) {
  const [removing, setRemoving] = useState<string>()
  const locked = busy || status.signingIn
  const emailCounts = new Map<string, number>()
  for (const {email} of status.accounts) {
    if (email) emailCounts.set(email, (emailCounts.get(email) ?? 0) + 1)
  }
  return <Section title={copy.account} action={
    <Button className="siwc-action siwc-text-action siwc-refresh" size="sm" variant="ghost" disabled={busy || refreshing}
      onClick={() => { void controller.run('status') }}>{refreshing ? copy.refreshing : copy.refresh}</Button>
  }>
    {status.accounts.length > 0 ? <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 12px' }}>
      {status.accounts.map((account) => {
        const current = account.id === status.activeAccountId
        const {email} = account
        const repeatedEmail = email && emailCounts.get(email)! > 1
        const name = email ?? `${copy.account} ${account.id.slice(0, 8)}`
        return <li key={account.id} style={{ padding: '4px 0' }}>
          <div style={spread}>
            <div style={{ ...row, minWidth: 0, flex: '1 1 240px', gap: 10 }}>
              <span style={{ fontWeight: current ? 600 : 400, overflowWrap: 'anywhere', minWidth: 0 }}>{name}{repeatedEmail && <span style={{ color: secondary, fontSize: 12, marginLeft: 8 }}>{account.id.slice(0, 8)}</span>}</span>
              {current && <Tag tone="info">{account.authenticated ? copy.active : copy.selected}</Tag>}
              {!account.authenticated && <Tag tone="warning">{copy.signInRequired}</Tag>}
            </div>
            <div className="siwc-account-actions">
              {!current && account.authenticated && <Button className="siwc-action siwc-outline" size="sm" variant="outline" disabled={locked}
                onClick={() => { setRemoving(undefined); void controller.run('switchAccount', account.id) }}>{copy.switchAccount}</Button>}
              <span>
                {(!account.authenticated || current || !account.planEnabled) && <Button className="siwc-action siwc-text-action" size="sm" variant="ghost" disabled={locked}
                  onClick={() => { void controller.run('reauthorizeAccount', account.id) }}>{account.authenticated ? copy.reconnect : copy.signInAgain}</Button>}
                {account.authenticated && <Button className="siwc-action siwc-text-action" size="sm" variant="ghost" disabled={locked}
                  onClick={() => { setRemoving(account.id) }}>{copy.signOut}</Button>}
              </span>
            </div>
          </div>
          {removing === account.id && <div style={{ ...row, marginTop: 12 }} role="group" aria-label={copy.confirmSignOut}>
            <span style={{ fontSize: 12, flex: '1 1 220px' }}>{copy.signOutPrompt}</span>
            <Button className="siwc-action siwc-outline" size="sm" variant="outline" disabled={locked} onClick={() => { setRemoving(undefined) }}>{copy.cancel}</Button>
            <Button className="siwc-action" size="sm" disabled={locked} onClick={() => { setRemoving(undefined); void controller.run('removeAccount', account.id) }}>{copy.signOut}</Button>
          </div>}
        </li>
      })}
    </ul> : null}
    <div style={row}>
      <Button className={`siwc-action siwc-slot siwc-add${status.accounts.length ? ' siwc-outline' : ''}`}
        size="sm" variant={status.accounts.length ? 'outline' : 'primary'} disabled={locked} onClick={() => { void controller.run('addAccount') }}>
        {status.accounts.length ? copy.addAccount : copy.signIn}
      </Button>
      {status.signingIn && <>
        <span role="status" style={{ ...hint, flex: '1 1 180px' }}>{copy.continueInBrowser}</span>
        <Button className="siwc-action" size="sm" disabled={busy} onClick={() => { void controller.run('cancelSignIn') }}>{copy.cancel}</Button>
      </>}
    </div>
    {status.authenticated && !status.planEnabled && <p role="status" style={{ ...hint, marginTop: 12 }}>{copy.grantAccess}</p>}
  </Section>
}

function Models({ copy, status, controller, busy, loading, error }: { copy: Copy; status: ClientStatus; controller: SiwcController; busy: boolean; loading?: boolean; error?: string }) {
  const [expanded, setExpanded] = useState(false)
  const [selectedModel, setSelectedModel] = useState('')
  const model = status.models.find(model => model.id === selectedModel) ?? status.models[0]
  return <Section title={copy.models} action={
    <Button className="siwc-action siwc-text-action siwc-refresh" size="sm" variant="ghost" disabled={busy || loading || !status.planEnabled}
      onClick={() => { void controller.run('refreshModels') }}>{loading ? copy.refreshing : copy.refreshModels}</Button>
  }>
    {error && <p role="status" style={hint}>{error}</p>}
    <p style={hint}>{status.models.length ? copy.chooseModel : copy.noModels}</p>
    {status.availability === 'usage-limited' && <p role="status" style={{ ...hint, marginBottom: 12 }}>{copy.limited}</p>}
    {status.availability === 'unavailable' && <p role="status" style={{ ...hint, marginBottom: 12 }}>{copy.unavailable}</p>}
    {model && <div style={{ marginTop: 12 }}>
      <DisclosureRow rowClassName="siwc-disclosure" icon={<IconContextInjectionOutlineRegular />} title={copy.contextWindow} expandable expandOnRowClick
        open={expanded} onToggle={() => setExpanded(value => !value)}>
        {expanded && <div className="siwc-field siwc-columns">
          <label htmlFor="dsh-siwc-model">{copy.model}</label>
          <ModelMenu label={copy.model} models={status.models} model={model}
            disabled={busy || Boolean(loading)} onSelect={setSelectedModel} />
        </div>}
      </DisclosureRow>
      {/* DisclosureRow unmounts its children on collapse. Keep the draft mounted until its key changes. */}
      {status.activeAccountId && <div hidden={!expanded}>
        <ContextWindow key={`${status.activeAccountId}:${model.id}:${model.contextWindowOverride ?? 'default'}`}
          copy={copy} accountId={status.activeAccountId} model={model} controller={controller} busy={busy} />
      </div>}
    </div>}
  </Section>
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section aria-label={title} style={{ paddingBottom: 24 }}>
    <div style={{ ...spread, marginBottom: 8 }}>
      <h3 style={{ fontSize: 14, fontWeight: 600, margin: 0 }}>{title}</h3>
      {action}
    </div>
    {children}
  </section>
}
