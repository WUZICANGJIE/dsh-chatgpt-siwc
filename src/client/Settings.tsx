import { useEffect, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import { Button, Switch, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientStatus, SiwcController } from './controller.js'
import type { Copy, settingsLocale } from './locale.js'
import { ContextWindow } from './ContextWindow.js'

const secondary = 'var(--dsw-alias-text-secondary)'
const border = '1px solid var(--dsw-alias-border-default, color-mix(in srgb, currentColor 14%, transparent))'
const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const spread: CSSProperties = { ...row, justifyContent: 'space-between', columnGap: 20 }
const hint: CSSProperties = { margin: 0, color: secondary, fontSize: 12, lineHeight: 1.6 }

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
  const busy = Boolean(pending)
  const message = (error ?? status?.error)?.[copy.language]
  if (!status) return <div role="status" style={{ fontSize: 14 }}>{message ?? copy.checking}{error && <Button size="sm" onClick={() => { void controller.run('status') }}>{copy.retry}</Button>}</div>
  return (
    <div style={{ color: 'var(--dsw-alias-text-primary)', fontSize: 14, lineHeight: 1.5, maxWidth: 720, width: '100%', minWidth: 0 }} aria-label={copy.connection} aria-busy={busy}>
      {message && <p role="alert" style={{ margin: '0 0 20px', overflowWrap: 'anywhere' }}>{message}</p>}
      <Accounts copy={copy} status={status} controller={controller} busy={busy} refreshing={statusPending} />
      {status.planEnabled && <Models copy={copy} key={status.activeAccountId} status={status} controller={controller} busy={busy} loading={modelsPending} error={modelsError?.[copy.language]} />}
      {status.authenticated && <>
        <details style={{ paddingTop: 20, borderTop: border }}>
          <summary style={{ cursor: 'pointer', fontSize: 13 }}>{copy.advanced}</summary>
          <div style={{ ...spread, alignItems: 'flex-start', marginTop: 16 }}>
            <div style={{ flex: '1 1 260px' }}>
              <span>{copy.background}</span>
              <p style={{ ...hint, marginTop: 4 }}>{copy.example}</p>
            </div>
            <Switch checked={status.allowBackground} label={copy.backgroundLabel} disabled={busy || !status.planEnabled}
              onChange={allowed => { void controller.run('setBackgroundAllowed', allowed) }} />
          </div>
        </details>
      </>}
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
  return <Section title={copy.account} first action={<Button size="sm" variant="ghost" disabled={busy || refreshing} onClick={() => { void controller.run('status') }}>{refreshing ? copy.refreshing : copy.refresh}</Button>}>
    {status.accounts.length > 0 ? <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 16px' }}>
      {status.accounts.map((account) => {
        const current = account.id === status.activeAccountId
        const {email} = account
        const repeatedEmail = email && emailCounts.get(email)! > 1
        const name = email ?? `${copy.account} ${account.id.slice(0, 8)}`
        return <li key={account.id} style={{ padding: '14px 0', borderBottom: border }}>
          <div style={spread}>
            <div style={{ ...row, minWidth: 0, flex: '1 1 240px', gap: 10 }}>
              <span style={{ fontWeight: current ? 600 : 400, overflowWrap: 'anywhere', minWidth: 0 }}>{name}{repeatedEmail && <span style={{ color: secondary, fontSize: 12, marginLeft: 8 }}>{account.id.slice(0, 8)}</span>}</span>
              {current && <Tag tone="info">{account.authenticated ? copy.active : copy.selected}</Tag>}
              {!account.authenticated && <span style={{ color: secondary, fontSize: 12 }}>{copy.signInRequired}</span>}
            </div>
            <div style={row}>
              {!current && account.authenticated && <Button size="sm" variant="outline" disabled={locked} onClick={() => { setRemoving(undefined); void controller.run('switchAccount', account.id) }}>{copy.switchAccount}</Button>}
              {(!account.authenticated || current || !account.planEnabled) && <Button size="sm" variant="ghost" disabled={locked} onClick={() => { void controller.run('reauthorizeAccount', account.id) }}>{account.authenticated ? copy.reconnect : copy.signInAgain}</Button>}
              {account.authenticated && <Button size="sm" variant="ghost" disabled={locked} onClick={() => { setRemoving(account.id) }}>{copy.signOut}</Button>}
            </div>
          </div>
          {removing === account.id && <div style={{ ...row, marginTop: 12 }} role="group" aria-label={copy.confirmSignOut}>
            <span style={{ fontSize: 12, flex: '1 1 220px' }}>{copy.signOutPrompt}</span>
            <Button size="sm" variant="outline" disabled={locked} onClick={() => { setRemoving(undefined) }}>{copy.cancel}</Button>
            <Button size="sm" disabled={locked} onClick={() => { setRemoving(undefined); void controller.run('removeAccount', account.id) }}>{copy.signOut}</Button>
          </div>}
        </li>
      })}
    </ul> : null}
    <div style={row}>
      <Button size="sm" variant={status.accounts.length ? 'outline' : 'primary'} disabled={locked} onClick={() => { void controller.run('addAccount') }}>
        {status.accounts.length ? copy.addAccount : copy.signIn}
      </Button>
      {status.signingIn && <>
        <span role="status" style={{ ...hint, flex: '1 1 180px' }}>{copy.continueInBrowser}</span>
        <Button size="sm" disabled={busy} onClick={() => { void controller.run('cancelSignIn') }}>{copy.cancel}</Button>
      </>}
    </div>
    {status.authenticated && !status.planEnabled && <p role="status" style={{ ...hint, marginTop: 12 }}>{copy.grantAccess}</p>}
  </Section>
}

function Models({ copy, status, controller, busy, loading, error }: { copy: Copy; status: ClientStatus; controller: SiwcController; busy: boolean; loading?: boolean; error?: string }) {
  const [selectedModel, setSelectedModel] = useState('')
  const model = status.models.find(model => model.id === selectedModel) ?? status.models[0]
  const modelId = model?.id ?? ''
  return <Section title={copy.models} action={<Button size="sm" variant="ghost" disabled={busy || loading || !status.planEnabled} onClick={() => { void controller.run('refreshModels') }}>{loading ? copy.refreshing : copy.refreshModels}</Button>}>
    {error && <p role="status" style={hint}>{error}</p>}
    <p style={hint}>{status.models.length ? copy.chooseModel : copy.noModels}</p>
    {status.availability === 'usage-limited' && <p role="status" style={{ ...hint, marginBottom: 12 }}>{copy.limited}</p>}
    {status.availability === 'unavailable' && <p role="status" style={{ ...hint, marginBottom: 12 }}>{copy.unavailable}</p>}
    {status.models.length > 0 && <details style={{marginTop: 12}}>
      <summary style={{cursor: 'pointer'}}>{copy.contextWindow}</summary>
      <div style={{...row, marginTop: 12}}>
      <label htmlFor="dsh-siwc-model">{copy.model}</label>
      <select id="dsh-siwc-model" value={modelId} disabled={busy || !status.models.length} onChange={event => { setSelectedModel(event.target.value) }}
        style={{ color: 'inherit', background: 'var(--dsw-alias-bg-base, transparent)', border, borderRadius: 6, padding: '6px 10px', font: 'inherit', flex: '1 1 220px', minWidth: 0, maxWidth: '100%' }}>
        {!status.models.length && <option value="">{copy.refreshFirst}</option>}
        {status.models.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
      </select>
    </div>
    {model && status.activeAccountId && <ContextWindow
      key={`${status.activeAccountId}:${model.id}:${model.contextWindowOverride ?? 'default'}`}
      copy={copy} accountId={status.activeAccountId} model={model} controller={controller} busy={busy} />}
    </details>}
  </Section>
}

function Section({ title, action, first, children }: { title: string; action?: ReactNode; first?: boolean; children: ReactNode }) {
  return <section aria-label={title} style={{ padding: first ? '0 0 24px' : '24px 0', borderTop: first ? undefined : border }}>
    <div style={{ ...spread, marginBottom: 16 }}>
      <h3 style={{ fontSize: 14, fontWeight: 600, margin: 0 }}>{title}</h3>
      {action}
    </div>
    {children}
  </section>
}
