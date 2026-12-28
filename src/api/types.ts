export interface ContextWindowSetting { accountId: string; modelId: string; contextWindow: number | null }
export interface ContextWindowOverride { modelId: string; contextWindow: number }
export interface ClearContextWindowsSetting { accountId: string; expected: ContextWindowOverride[] }

export interface SiwcStatus {
  accounts: { id: string; email?: string; authenticated: boolean; planEnabled: boolean }[]
  activeAccountId?: string
  authenticated: boolean
  signingIn: boolean
  email?: string
  planEnabled: boolean
  availability: 'ready' | 'unavailable' | 'usage-limited'
  error?: string
  models: { id: string; name: string; contextWindow?: number; defaultContextWindow?: number; maxContextWindow?: number; contextWindowOverride?: number }[]
  contextWindowOverrides?: ContextWindowOverride[]
  allowBackground: boolean
}

export interface SiwcRemote {
  setContextWindow(setting: ContextWindowSetting): Promise<SiwcStatus>
  clearContextWindows(setting: ClearContextWindowsSetting): Promise<SiwcStatus>
  status(): Promise<SiwcStatus>
  addAccount(): Promise<SiwcStatus>
  switchAccount(accountId: string): Promise<SiwcStatus>
  removeAccount(accountId: string): Promise<SiwcStatus>
  reauthorizeAccount(accountId: string): Promise<SiwcStatus>
  beginSignIn(): Promise<SiwcStatus>
  cancelSignIn(): Promise<SiwcStatus>
  signOut(): Promise<SiwcStatus>
  refreshModels(): Promise<SiwcStatus>
  setBackgroundAllowed(allowed: boolean): Promise<SiwcStatus>
}
