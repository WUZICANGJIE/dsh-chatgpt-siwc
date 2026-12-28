import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import {
  Button, DisclosureRow, IconEllipsisOutlineRegular, Menu,
  IconLoadingOutlineRegular, IconRefreshOutlineRegular, IconSettingsOutlineRegular, Switch, Tag, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ClientStatus, SiwcController } from './controller.js'
import type { Copy, settingsLocale } from './locale.js'
import { ContextWindow } from './ContextWindow.js'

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
  .siwc-account-actions { display: flex; align-items: center; gap: 8px; }
  .siwc-account-actions .siwc-outline { min-width: var(--siwc-button); }
  .siwc-settings .siwc-text-action {
    border-inline: 0;
    padding-inline: 6px;
    margin-inline-end: -6px;
    justify-content: center;
    white-space: nowrap;
  }
  .siwc-settings .siwc-icon-action { width: 28px; height: 28px; padding: 0; flex: none; }
  @media (prefers-reduced-motion: no-preference) {
    .siwc-settings .siwc-icon-action[aria-busy=true] svg { animation: siwc-spin 1s linear infinite; }
  }
  @keyframes siwc-spin { to { transform: rotate(1turn); } }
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
  .siwc-overrides { margin: 0; padding: 0; list-style: none; }
  .siwc-overrides > li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    column-gap: 8px;
  }
  .siwc-missing-model {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    overflow-wrap: anywhere;
  }
  /* The auto track excludes the negative end margin; keep the full padded hit area. */
  .siwc-overrides .siwc-text-action { max-width: none; }
  .siwc-settings .siwc-override {
    border-radius: var(--dsw-radius-lg, 16px);
    display: flex;
    min-width: 0;
    border: 0;
    align-items: center;
    gap: 8px;
    justify-content: space-between;
    min-height: 32px;
    height: auto;
    padding: 2px 8px;
    width: 100%;
    box-sizing: border-box;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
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
    let attempted: string | undefined
    const unsubscribe = controller.subscribe(() => {
      const {status, pending, statusPending, modelsPending, error} = controller.getSnapshot()
      if (!status || pending) return
      if (modelsPending) {
        attempted = status.activeAccountId
        return
      }
      if (statusPending || error) return
      if (!status.authenticated || !status.planEnabled || status.models.length || status.signingIn) {
        attempted = undefined
        return
      }
      if (!status.activeAccountId || attempted === status.activeAccountId) return
      attempted = status.activeAccountId
      void controller.run('refreshModels')
    })
    void controller.openSettings()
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
      {status.planEnabled && <Models copy={copy} status={status} controller={controller} busy={busy}
        loading={modelsPending || (!status.models.length && (status.signingIn || statusPending))} error={modelsError?.[copy.language]} />}
      {!status.planEnabled && status.authenticated && status.activeAccountId && status.contextWindowOverrides.length > 0 &&
        <ContextWindow copy={copy} status={{...status, models: []}} accountId={status.activeAccountId}
          controller={controller} busy={busy} />}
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

function RefreshButton({ label, loading, disabled, onClick }: {
  label: string; loading?: boolean; disabled: boolean; onClick: () => void
}) {
  const Icon = loading ? IconLoadingOutlineRegular : IconRefreshOutlineRegular
  return <Tooltip label={label} portal side="top" align="end">
    <Button type="button" className="siwc-icon-action siwc-refresh" size="sm" variant="ghost"
      aria-label={label} aria-busy={Boolean(loading)} disabled={disabled || Boolean(loading)} onClick={onClick}>
      <Icon size={16} aria-hidden />
    </Button>
  </Tooltip>
}

function AccountActions({ copy, account, name, current, locked, controller, confirm }: {
  copy: Copy; account: ClientStatus['accounts'][number]; name: string; current: boolean; locked: boolean
  controller: SiwcController; confirm: (id?: string) => void
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (locked) setOpen(false)
  }, [locked])
  const items = []
  if (!account.authenticated || current || !account.planEnabled) {
    items.push({id: 'login', label: account.authenticated ? copy.reconnect : copy.signInAgain})
  }
  if (account.authenticated) items.push({id: 'remove', label: copy.signOut, danger: true})
  const expanded = open && !locked
  return <div className="siwc-account-actions" onKeyDown={event => {
    // Native Menu commits on Tab. Leave via the trigger without starting sign-in.
    if (!expanded || event.key !== 'Tab') return
    event.preventDefault()
    event.stopPropagation()
    setOpen(false)
    trigger.current?.focus({preventScroll: true})
  }}>
    {!current && account.authenticated && <Button className="siwc-action siwc-outline" size="sm" variant="outline" disabled={locked}
      onClick={() => { confirm(); void controller.run('switchAccount', account.id) }}>{copy.switchAccount}</Button>}
    <Menu open={expanded} items={items} portal align="end" autoFocus onClose={() => setOpen(false)}
      onSelect={id => {
        setOpen(false)
        if (locked) return
        if (id === 'remove') confirm(account.id)
        if (id === 'login') void controller.run('reauthorizeAccount', account.id)
      }} anchor={
        <Tooltip label={copy.accountActions} disabled={expanded} portal side="top" align="end">
          <Button ref={trigger} type="button" className="siwc-icon-action" variant="ghost" size="sm" disabled={locked}
            aria-haspopup="menu" aria-expanded={expanded} aria-label={`${copy.accountActions}: ${name}`}
            onClick={() => { confirm(); setOpen(!open) }}>
            <IconEllipsisOutlineRegular size={16} aria-hidden />
          </Button>
        </Tooltip>
      } />
  </div>
}

function Accounts({ copy, status, controller, busy, refreshing }: { copy: Copy; status: ClientStatus; controller: SiwcController; busy: boolean; refreshing?: boolean }) {
  const [removing, setRemoving] = useState<string>()
  const locked = busy || status.signingIn
  const emailCounts = new Map<string, number>()
  for (const {email} of status.accounts) {
    if (email) emailCounts.set(email, (emailCounts.get(email) ?? 0) + 1)
  }
  return <Section title={copy.account} action={
    <RefreshButton label={refreshing ? copy.refreshingAccount : copy.refreshAccount} loading={refreshing}
      disabled={busy} onClick={() => { void controller.run('status') }} />
  }>
    {status.accounts.length > 0 ? <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 12px' }}>
      {status.accounts.map((account) => {
        const current = account.id === status.activeAccountId
        const {email} = account
        const repeatedEmail = email && emailCounts.get(email)! > 1
        const name = email ?? `${copy.account} ${account.id.slice(0, 8)}`
        return <li key={account.id} style={{ padding: '4px 0' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center', gap: 12 }}>
            <div style={{ ...row, minWidth: 0 }}>
              <span style={{ fontWeight: current ? 600 : 400, overflowWrap: 'anywhere', minWidth: 0 }}>{name}{repeatedEmail && <span style={{ color: secondary, fontSize: 12, marginLeft: 8 }}>{account.id.slice(0, 8)}</span>}</span>
              {current && <Tag tone="info">{account.authenticated ? copy.active : copy.selected}</Tag>}
              {!account.authenticated && <Tag tone="warning">{copy.signInRequired}</Tag>}
            </div>
            <AccountActions copy={copy} account={account} current={current} locked={locked} controller={controller}
              name={repeatedEmail ? `${name} ${account.id.slice(0, 8)}` : name} confirm={setRemoving} />
          </div>
          {removing === account.id && account.authenticated && <div style={{ ...row, marginTop: 12 }} role="group" aria-label={copy.confirmSignOut}>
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
      {status.signingIn && <div style={{ ...row, flexWrap: 'nowrap' }}>
        <span role="status" style={hint}>{copy.continueInBrowser}</span>
        <Button className="siwc-action" size="sm" disabled={busy} onClick={() => { void controller.run('cancelSignIn') }}>{copy.cancel}</Button>
      </div>}
    </div>
    {status.authenticated && !status.planEnabled && <p role="status" style={{ ...hint, marginTop: 12 }}>{copy.grantAccess}</p>}
  </Section>
}

function Models({ copy, status, controller, busy, loading, error }: { copy: Copy; status: ClientStatus; controller: SiwcController; busy: boolean; loading?: boolean; error?: string }) {
  return <Section title={copy.models} action={
    <RefreshButton label={loading ? copy.refreshingModels : copy.refreshModels} loading={loading}
      disabled={busy || !status.planEnabled} onClick={() => { void controller.run('refreshModels') }} />
  }>
    {error && <p role="status" style={hint}>{error}</p>}
    <p style={hint}>{status.models.length
      ? copy.modelSummary(status.models.length, status.contextWindowOverrides.length)
      : loading ? copy.refreshingModels : copy.noModels}</p>
    {status.availability === 'usage-limited' && <p role="status" style={{ ...hint, marginBottom: 12 }}>{copy.limited}</p>}
    {status.availability === 'unavailable' && !loading && <p role="status" style={{ ...hint, marginBottom: 12 }}>{copy.unavailable}</p>}
    {status.activeAccountId && <ContextWindow copy={copy} status={status} accountId={status.activeAccountId}
      controller={controller} busy={busy || Boolean(loading)} />}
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
