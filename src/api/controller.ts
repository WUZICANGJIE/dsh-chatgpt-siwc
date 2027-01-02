import { LlmError, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { AuthError, SiwcAuth, type SignInAttempt } from '../auth/index.js'
import { ChatGPTSiwcAdapter, type ProviderConnection, type ProviderDependencies } from '../provider/adapter.js'
import { CAPABILITY_PROJECTION_VERSION, CapabilityRegistry } from '../provider/capabilities.js'
import { ProviderError, siwcError } from '../provider/errors.js'
import { ConnectionStore, connectionId, deriveReplayScope, type StoredState } from '../storage/state.js'
import { authorizeCall, type SessionLineage } from '../policy/authorize.js'
import { openSignIn } from './browser.js'
import type { ClearContextWindowsSetting, ContextWindowSetting, SiwcRemote, SiwcStatus } from './types.js'

export class Controller implements SiwcRemote {
  readonly adapter: ChatGPTSiwcAdapter
  private readonly capabilities = new CapabilityRegistry()
  private readonly lifetime = new AbortController()
  private connectionLifetime = new AbortController()
  private attempt?: SignInAttempt
  private signingIn = false
  private error?: string
  private availability: SiwcStatus['availability'] = 'ready'
  private transition: Promise<unknown> = Promise.resolve()

  constructor(private readonly store: ConnectionStore,
    private readonly header: (id: string) => SessionLineage | undefined,
    image: ProviderDependencies['image'],
    private readonly auth = new SiwcAuth(),
    private readonly browser = openSignIn,
    imageAccess?: ProviderDependencies['imageAccess'],
    runtime: Pick<ProviderDependencies, 'sessionScope' | 'confirmedResponses' | 'websocket' | 'socketFactory'> = {},
  ) {
    this.adapter = new ChatGPTSiwcAdapter({
      capabilities: this.capabilities,
      onCapability: async (model, capability, status, connection) => {
        if (connection.accountId) {
          await this.store.recordCapability(connection.accountId, connection.grantEpoch ?? 1, model, capability, status, CAPABILITY_PROJECTION_VERSION)
        }
      },
      enhancements: (_options, connection) => {
        const settings = connection.cacheSettings
        if (!settings) return undefined
        return {
          ...(settings.ttl ? { cacheOptions: { mode: 'implicit' as const, ttl: settings.ttl } } : {}),
          ...(settings.configurationUpdate ? { configurationUpdate: true } : {}),
          ...(settings.toolAdditions ? { toolUpdate: 'addition-only' as const } : {}),
        }
      },
      sessionKind: options => {
        if (!options.sessionId || options.purpose) return 'other'
        const header = this.header(options.sessionId)
        if (!header) return 'other'
        return header.origin === 'subagent' ? 'subagent' : 'conversation'
      },
      connection: (signal, rejected) => this.connection(signal, rejected),
      authorize: (options, connection) => this.authorize(options, connection), image, imageAccess,
      onSuccess: connection => {
        if (connection.signal?.aborted) return
        this.availability = 'ready'
        this.error = undefined
      },
      onError: (error, connection) => { if (!connection.signal?.aborted) this.capture(error) },
      contextWindow: async (connection, model) => {
        connection.signal?.throwIfAborted()
        const state = await this.readState()
        if (connection.id !== connectionId(state)) throw siwcError('ChatGPT 连接已变更。', 'SIWC_CONNECTION_CHANGED')
        return Object.hasOwn(state.contextWindows, model.id) ? state.contextWindows[model.id] : undefined
      },
      ...runtime,
    })
  }
  private hydrateState(state: StoredState): StoredState {
    if (state.accountId && state.capabilities) {
      this.capabilities.hydrate(deriveReplayScope(this.store.profileScope, state.accountId, state.grantEpoch ?? 1), state.capabilities)
    }
    return state
  }
  private async readState(): Promise<StoredState> {
    return this.hydrateState(await this.store.read())
  }
  private async connection(signal?: AbortSignal, rejectedAccessToken?: string): Promise<ProviderConnection> {
    const lifetime = this.connectionLifetime.signal
    const combined = signal
      ? AbortSignal.any([lifetime, this.lifetime.signal, signal])
      : AbortSignal.any([lifetime, this.lifetime.signal])
    combined.throwIfAborted()
    const value = await this.store.connection(combined, rejectedAccessToken)
    combined.throwIfAborted()
    this.capabilities.hydrate(value.replayScope, value.capabilities)
    return { ...value, signal: combined }
  }
  private async authorize(options: GenerateOptions<string>, connection: ProviderConnection): Promise<void> {
    connection.signal?.throwIfAborted()
    const state = await this.readState()
    if (!state.credential || connection.id !== connectionId(state)) {
      throw siwcError('ChatGPT 连接已变更，请重新发起请求。', 'SIWC_CONNECTION_CHANGED')
    }
    authorizeCall(state, options)
  }
  private capture(error: unknown, affectConnection = true): void {
    if (error instanceof AuthError || error instanceof LlmError) this.error = error.message
    else this.error = 'ChatGPT 连接操作失败，请检查网络后重试。'
    if (!affectConnection) return
    this.availability = error instanceof ProviderError && error.providerCode === 'subscription_sharing_usage_limit_exceeded'
      ? 'usage-limited' : 'unavailable'
  }
  private resetConnection(): void {
    this.connectionLifetime.abort()
    this.connectionLifetime = new AbortController()
    this.adapter.clearModels()
    this.adapter.resetConnections()
    this.availability = 'ready'
    this.error = undefined
  }
  private cancelAttempt(): void {
    this.attempt?.cancel()
    this.attempt = undefined
    this.signingIn = false
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.transition.then(action, action)
    this.transition = next.catch(() => {})
    return next
  }
  async status(): Promise<SiwcStatus> {
    const connection = this.connectionLifetime
    const { state, accounts } = await this.store.snapshot()
    // A login or switch completed during the read. Do not pair old credentials
    // with the new connection's catalog and terminal sign-in state.
    if (connection !== this.connectionLifetime) return this.status()
    this.hydrateState(state)
    const planEnabled = state.credential?.grantedScopes.includes('chatgpt.tokens.use.direct') ?? false
    const models = planEnabled ? this.adapter.cachedModels(connectionId(state)) : undefined
    return {
      accounts, activeAccountId: state.accountId,
      authenticated: !!state.credential, signingIn: this.signingIn,
      email: state.registration?.displayEmail,
      planEnabled,
      availability: this.availability, error: this.error,
      contextWindowOverrides: state.accountId
        ? Object.entries(state.contextWindows).map(([modelId, contextWindow]) => ({modelId, contextWindow}))
        : [],
      models: (models ?? []).map(model => {
        const override = Object.hasOwn(state.contextWindows, model.id) ? state.contextWindows[model.id] : undefined
        const defaultContextWindow = model.context?.contextWindow
        const effective = override ?? defaultContextWindow
        return {id: model.id, name: model.name ?? model.id,
          ...(defaultContextWindow === undefined ? {} : {defaultContextWindow}),
          ...(model.maxContextWindow === undefined ? {} : {maxContextWindow: model.maxContextWindow}),
          ...(effective === undefined ? {} : {contextWindow: effective}),
          ...(override === undefined ? {} : {contextWindowOverride: override})}
      }),
      allowBackground: state.allowBackground,
    }
  }
  beginSignIn(): Promise<SiwcStatus> { return this.startSignIn(false) }
  addAccount(): Promise<SiwcStatus> { return this.startSignIn(true) }
  reauthorizeAccount(accountId: string): Promise<SiwcStatus> { return this.startSignIn(false, accountId) }
  private async startSignIn(fresh: boolean, accountId?: string): Promise<SiwcStatus> {
    return this.serial(async () => {
      this.cancelAttempt()
      this.error = undefined
      this.signingIn = true
      try {
        const attempt = await this.auth.beginSignIn({ hostId: await this.store.hostId(),
          registration: fresh ? undefined : await this.store.returningRegistration(accountId), signal: this.lifetime.signal })
        this.attempt = attempt
        void attempt.completion.then(value => this.serial(async () => {
          if (this.attempt !== attempt || this.lifetime.signal.aborted) return
          await this.store.connect(value)
          this.resetConnection()
          // The client stops polling on the first completed sign-in snapshot.
          if (value.grantedScopes.includes('chatgpt.tokens.use.direct')) await this.refreshModels()
          this.signingIn = false
          this.attempt = undefined
        })).catch(error => {
          if (this.attempt !== attempt) return
          this.signingIn = false
          this.attempt = undefined
          this.capture(error, false)
        })
        await this.browser(attempt.authorizationUrl)
      } catch (error) {
        this.attempt?.cancel()
        this.attempt = undefined
        this.signingIn = false
        this.capture(error, false)
      }
      return this.status()
    })
  }
  async cancelSignIn(): Promise<SiwcStatus> {
    return this.serial(async () => {
      this.attempt?.cancel()
      this.attempt = undefined
      this.signingIn = false
      return this.status()
    })
  }
  async switchAccount(accountId: string): Promise<SiwcStatus> {
    return this.serial(async () => {
      try {
        await this.store.switchAccount(accountId)
        this.cancelAttempt()
        this.resetConnection()
        if ((await this.store.read()).credential?.grantedScopes.includes('chatgpt.tokens.use.direct')) {
          await this.refreshModels()
        }
      } catch (error) { this.capture(error) }
      return this.status()
    })
  }
  async removeAccount(accountId: string): Promise<SiwcStatus> {
    return this.serial(() => this.disconnect(accountId))
  }
  async signOut(): Promise<SiwcStatus> {
    return this.serial(async () => {
      const id = await this.store.activeAccountId()
      if (id) return this.disconnect(id, true)
      this.cancelAttempt()
      return this.status()
    })
  }
  private async disconnect(accountId: string, knownActive?: boolean): Promise<SiwcStatus> {
    this.cancelAttempt()
    const active = knownActive ?? (await this.store.activeAccountId() === accountId)
    if (active) {
      this.connectionLifetime.abort()
      this.adapter.resetConnections()
    }
    try {
      const revoked = await this.store.removeAccount(accountId)
      if (active) this.resetConnection()
      if (active && (await this.store.read()).credential?.grantedScopes.includes('chatgpt.tokens.use.direct')) {
        await this.refreshModels()
      }
      if (!revoked) this.error = '已退出本机连接；远程撤销尚未确认，可在 ChatGPT 设置中断开应用。'
    } catch (error) {
      if (active) this.resetConnection()
      this.capture(error)
    }
    return this.status()
  }
  async refreshModels(): Promise<SiwcStatus> {
    const lifetime = this.connectionLifetime.signal
    try {
      await this.adapter.refreshModels(AbortSignal.any([lifetime, AbortSignal.timeout(20_000)]))
      lifetime.throwIfAborted()
      this.error = undefined
      this.availability = 'ready'
    } catch (error) { if (!lifetime.aborted) this.capture(error) }
    return this.status()
  }
  private updateContextWindows(accountId: string,
    mutate: (state: Pick<StoredState, 'contextWindows'>, connection: string) => void,
  ): Promise<SiwcStatus> {
    return this.serial(async () => {
      await this.store.update(state => {
        if (state.accountId !== accountId || !state.credential) {
          throw siwcError('当前账号已变更，请刷新后重试。', 'SIWC_CONNECTION_CHANGED')
        }
        mutate(state, connectionId(state))
      })
      return this.status()
    })
  }
  setContextWindow({accountId, modelId, contextWindow: value}: ContextWindowSetting): Promise<SiwcStatus> {
    return this.updateContextWindows(accountId, (state, connection) => {
      const model = this.adapter.cachedModels(connection)?.find(model => model.id === modelId)
      const resettingStored = value === null && Object.hasOwn(state.contextWindows, modelId)
      if (!model && !resettingStored) {
        throw siwcError('请先刷新模型目录并选择模型。', 'SIWC_MODEL_UNAVAILABLE')
      }
      if (value !== null && (!Number.isSafeInteger(value) || value <= 0 ||
        (model?.maxContextWindow !== undefined && value > model.maxContextWindow))) {
        throw siwcError('上下文窗口须为正整数，且不超过服务端提供的最大值。', 'SIWC_INVALID_CONTEXT_WINDOW')
      }
      if (value === null) delete state.contextWindows[modelId]
      else state.contextWindows = {...state.contextWindows, [modelId]: value}
    })
  }
  clearContextWindows({accountId, expected}: ClearContextWindowsSetting): Promise<SiwcStatus> {
    return this.updateContextWindows(accountId, state => {
      const snapshot = new Map(expected.map(({modelId, contextWindow}) => [modelId, contextWindow]))
      const current = Object.entries(state.contextWindows)
      if (snapshot.size !== expected.length || snapshot.size !== current.length ||
        current.some(([id, value]) => snapshot.get(id) !== value)) {
        throw siwcError('上下文窗口设置已变更，请刷新后重试。', 'SIWC_CONNECTION_CHANGED')
      }
      state.contextWindows = {}
    })
  }
  async setBackgroundAllowed(allowed: boolean): Promise<SiwcStatus> {
    await this.store.update(state => { state.allowBackground = allowed })
    return this.status()
  }
  async dispose(): Promise<void> {
    this.lifetime.abort()
    this.connectionLifetime.abort()
    this.adapter.dispose()
    this.attempt?.cancel()
    await this.transition
  }
}
