import { settingsError, transportError, type SettingsError } from './errors.js'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SiwcStatus, ContextWindowSetting, ContextWindowOverride, ClearContextWindowsSetting } from '../api/types.js'

export interface RemoteFace {
  clearContextWindows(setting: ClearContextWindowsSetting): Promise<RemoteResult<SiwcStatus>>
  setContextWindow(setting: ContextWindowSetting): Promise<RemoteResult<SiwcStatus>>
  status(): Promise<RemoteResult<SiwcStatus>>
  addAccount(): Promise<RemoteResult<SiwcStatus>>
  switchAccount(accountId: string): Promise<RemoteResult<SiwcStatus>>
  removeAccount(accountId: string): Promise<RemoteResult<SiwcStatus>>
  reauthorizeAccount(accountId: string): Promise<RemoteResult<SiwcStatus>>
  beginSignIn(): Promise<RemoteResult<SiwcStatus>>
  cancelSignIn(): Promise<RemoteResult<SiwcStatus>>
  signOut(): Promise<RemoteResult<SiwcStatus>>
  refreshModels(): Promise<RemoteResult<SiwcStatus>>
  setBackgroundAllowed(allowed: boolean): Promise<RemoteResult<SiwcStatus>>
}

export type ClientStatus = Omit<SiwcStatus, 'error'> & {
  error?: SettingsError
  contextWindowOverrides: ContextWindowOverride[]
}

function clientStatus(status: SiwcStatus): ClientStatus {
  const contextWindowOverrides = status.contextWindowOverrides ?? status.models.flatMap(({id, contextWindowOverride}) =>
    contextWindowOverride === undefined ? [] : [{modelId: id, contextWindow: contextWindowOverride}])
  return {...status, contextWindowOverrides, error: status.error === undefined ? undefined : settingsError(status.error)}
}

function sameAccount(a: ClientStatus, b: ClientStatus): boolean {
  return a.activeAccountId === b.activeAccountId && a.authenticated === b.authenticated && a.planEnabled === b.planEnabled
}

function withCatalog(status: ClientStatus, catalog: ClientStatus): ClientStatus {
  const {models, contextWindowOverrides, availability, error} = catalog
  return {...status, models, contextWindowOverrides, availability, error}
}

export interface ClientSnapshot {
  status?: ClientStatus
  pending?: string
  statusPending?: boolean
  modelsPending?: boolean
  modelsError?: SettingsError
  error?: SettingsError
}

type ReadAction = 'status' | 'refreshModels'
type StatusAction = keyof RemoteFace
type ActionValue = string | boolean | ContextWindowSetting | ClearContextWindowsSetting
const pendingField = {status: 'statusPending', refreshModels: 'modelsPending'} as const
const errorField = {status: 'error', refreshModels: 'modelsError'} as const

/** Settings consume one public Host snapshot. */
export class SiwcController {
  private snapshot: ClientSnapshot = {}
  private readonly listeners = new Set<() => void>()
  private timer?: ReturnType<typeof setTimeout>
  private disposed = false
  private modelsRevision = 0
  private readonly reads = new Map<ReadAction, Promise<void>>()

  constructor(private readonly remote: RemoteFace) {}

  getSnapshot = (): ClientSnapshot => this.snapshot
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  openSettings(): Promise<void> {
    // Neither a startup prefetch nor a previous mount can confirm the current account.
    this.reads.delete('status')
    return this.read('status')
  }

  async run(action: StatusAction, value?: ActionValue): Promise<void> {
    if (action === 'status' || action === 'refreshModels') return this.read(action)
    if (this.disposed || this.snapshot.pending) return
    const revision = this.modelsRevision
    const keepCatalogRead = action === 'setBackgroundAllowed' ||
      (action === 'removeAccount' && value !== this.snapshot.status?.activeAccountId)
    this.reads.delete('status')
    if (!keepCatalogRead) this.reads.delete('refreshModels')
    clearTimeout(this.timer)
    this.update({...this.snapshot, pending: action, error: undefined,
      statusPending: false, modelsPending: this.reads.has('refreshModels')})
    try {
      const result = await this.invoke(action, value)
      if (this.disposed) return
      if (result.ok) {
        const status = this.mergeRead('status', clientStatus(result.value), revision)
        this.update({...this.snapshot, status, pending: undefined})
      } else this.update({...this.snapshot, pending: undefined, error: settingsError(result.error.message)})
    } catch (error) {
      if (!this.disposed) this.update({...this.snapshot, pending: undefined, error: transportError(error)})
    }
    this.schedulePoll()
  }

  private read(action: ReadAction): Promise<void> {
    const existing = this.reads.get(action)
    if (existing) return existing
    if (this.disposed || this.snapshot.pending) return Promise.resolve()
    const revision = this.modelsRevision
    const task: Promise<void> = Promise.resolve().then(async () => {
      if (this.reads.get(action) !== task) return
      const settled: ClientSnapshot = {[pendingField[action]]: false}
      try {
        const result = await this.invoke(action)
        if (this.disposed || this.reads.get(action) !== task) return
        if (result.ok) settled.status = this.mergeRead(action, clientStatus(result.value), revision)
        else settled[errorField[action]] = settingsError(result.error.message)
      } catch (error) {
        settled[errorField[action]] = transportError(error)
      } finally {
        if (this.reads.get(action) === task && !this.disposed) {
          this.reads.delete(action)
          this.update({...this.snapshot, ...settled})
          this.schedulePoll()
        }
      }
    })
    this.reads.set(action, task)
    this.update({...this.snapshot, [pendingField[action]]: true, [errorField[action]]: undefined})
    return task
  }

  private mergeRead(action: ReadAction, result: ClientStatus, revision: number): ClientStatus {
    const current = this.snapshot.status
    if (!current) return result
    if (!sameAccount(current, result)) return action === 'status' ? result : current
    if (action === 'refreshModels') {
      this.modelsRevision++
      return withCatalog(current, result)
    }
    return this.modelsRevision !== revision ? withCatalog(result, current) : result
  }

  private schedulePoll(): void {
    clearTimeout(this.timer)
    if (this.snapshot.status?.signingIn && !this.disposed) {
      this.timer = setTimeout(() => { void this.run('status') }, 1_500)
    }
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.timer)
    this.reads.clear()
    this.listeners.clear()
  }

  private invoke(action: StatusAction, value?: ActionValue): Promise<RemoteResult<SiwcStatus>> {
    if (action === 'clearContextWindows') {
      if (!value || typeof value !== 'object' || !('expected' in value)) throw new Error('上下文窗口设置格式错误。')
      return this.remote.clearContextWindows(value)
    }
    if (action === 'setContextWindow') {
      if (!value || typeof value !== 'object' || !('contextWindow' in value)) throw new Error('上下文窗口设置格式错误。')
      return this.remote.setContextWindow(value)
    }
    if (action === 'setBackgroundAllowed') return this.remote[action](value === true)
    if (action === 'switchAccount' || action === 'removeAccount' || action === 'reauthorizeAccount') {
      return this.remote[action](String(value ?? ''))
    }
    return this.remote[action]()
  }

  private update(snapshot: ClientSnapshot): void {
    const previous = this.snapshot.status
    if (previous && snapshot.status && !sameAccount(previous, snapshot.status)) {
      // Old reads must neither block nor settle requests for the new account.
      this.reads.clear()
      snapshot = {...snapshot, statusPending: false, modelsPending: false, modelsError: undefined}
    }
    this.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
}
