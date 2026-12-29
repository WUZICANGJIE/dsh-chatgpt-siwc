import type { CacheSettings } from '../storage/state.js'
import {
  LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy,
  type GenerateOptions, type LlmModelInfo, type LlmResolvedModelInfo, type StreamChunk,
  type ImageAttachmentAccessResolver,
} from '@deepseek-ai/dsh-llm'
import { CapabilityRegistry, requestCapabilityProbes, type CapabilityProbe, type CapabilityStatus, type ProviderCapability } from './capabilities.js'
import { fetchCatalog, type CatalogModel } from './catalog.js'
import { checkResponse, ProviderError, siwcError } from './errors.js'
import { auxiliaryLimits, buildRequest, type RequestEnhancements, type ResolveImage } from './request.js'
import { parseEvents } from './stream.js'
import { readResponseEvents } from './sse.js'
import type { DurabilityDiagnostic } from './durability.js'
import type { ReplayContext } from './replay.js'
import { requestSessionId, resolveReplayScope } from './session.js'
import { authenticatedFetch } from './http.js'
import { createAttemptBudget, ResponsesTransport, type AttemptBudget, type SocketFactory } from './transport/index.js'

export interface ProviderConnection {
  id: string; accountId?: string; grantEpoch?: number; activeGeneration?: number; credentialGeneration?: number
  replayScope?: string; legacyConnectionId?: string; accessToken: string; signal?: AbortSignal
  cacheSettings?: CacheSettings
}

export interface ProviderDependencies {
  connection(signal?: AbortSignal, rejectedAccessToken?: string): Promise<ProviderConnection>
  authorize(options: GenerateOptions<string>, connection: ProviderConnection): Promise<void>
  image?: ResolveImage
  imageAccess?: ImageAttachmentAccessResolver
  contextWindow?(connection: ProviderConnection, model: CatalogModel): Promise<number | undefined>
  sessionKind?(options: GenerateOptions<string>): 'conversation' | 'subagent' | 'other'
  onSuccess?(connection: ProviderConnection): void
  onError?(error: ProviderError, connection: ProviderConnection): void
  enhancements?: RequestEnhancements | ((options: GenerateOptions<string>, connection: ProviderConnection) => RequestEnhancements | undefined)
  capabilities?: CapabilityRegistry
  onCapability?(model: string, capability: ProviderCapability, status: CapabilityStatus, connection: ProviderConnection): void | Promise<void>
  fetch?: typeof fetch
  sessionScope?: string
  confirmedResponses?(
    options: GenerateOptions<string>,
    context: ReplayContext,
    observe?: (value: DurabilityDiagnostic) => void,
    candidateResponseIds?: ReadonlySet<string>,
  ): Promise<ReadonlySet<string>>
  websocket?: boolean
  socketFactory?: SocketFactory
}

export class ChatGPTSiwcAdapter extends LlmAdapter {
  private catalogs = new Map<string, readonly CatalogModel[]>()
  private listing?: {id: string; request: Promise<readonly CatalogModel[]>}
  private fetcher: typeof fetch
  private readonly transport: ResponsesTransport
  readonly capabilities: CapabilityRegistry

  constructor(private readonly dependencies: ProviderDependencies) {
    super()
    this.fetcher = dependencies.fetch ?? fetch
    this.capabilities = dependencies.capabilities ?? new CapabilityRegistry()
    this.transport = new ResponsesTransport({
      headers: attributionHeaders(), socketFactory: dependencies.socketFactory,
      http: (body, headers, signal, connectionId, budget) => this.http(body, headers, signal, connectionId, budget),
    })
  }

  override providerInfo(provider: string) { return { id: provider, name: 'ChatGPT' } }
  override providerRetryPolicy() {
    const policy = resolveRetryPolicy(undefined, 'chatgpt-siwc.retryPolicy')
    if (policy.mode !== 'normal') return policy
    return Object.freeze({
      ...policy,
      retryableCodes: Object.freeze([...policy.retryableCodes, 'SIWC_SOCKET_INTERRUPTED']),
    })
  }
  cachedModels(connectionId: string) { return this.catalogs.get(connectionId) }
  clearModels(): void { this.catalogs.clear(); this.listing = undefined }
  resetConnections(): void { this.transport.invalidate() }
  notifyNetworkChange(): void { this.transport.notifyNetworkChange() }
  dispose(): void { this.transport.dispose(); this.clearModels() }

  async refreshModels(signal?: AbortSignal): Promise<readonly CatalogModel[]> {
    return this.loadListing(await this.dependencies.connection(signal), signal)
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const connection = await this.dependencies.connection()
    return this.catalogs.get(connection.id) ?? this.loadListing(connection)
  }

  // Share discovery between DSH and settings, not with cancellable inference calls.
  private async loadListing(connection: ProviderConnection, signal?: AbortSignal) {
    if (this.listing?.id === connection.id) return this.listing.request
    const request = this.catalog(connection, true, signal ?? AbortSignal.timeout(20_000))
    this.listing = {id: connection.id, request}
    try { return await request }
    finally { if (this.listing?.request === request) this.listing = undefined }
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return this.resolve(await this.dependencies.connection(signal), provider, model, signal)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    const connection = await this.dependencies.connection(signal)
    return {
      model: await this.resolve(connection, provider, model, signal),
      stream: (options: GenerateOptions<string>) => this.streamConnection(options, connection),
    }
  }

  override async *stream(options: GenerateOptions<string>): AsyncGenerator<StreamChunk> {
    yield* this.streamConnection(options)
  }

  private async catalog(connection: ProviderConnection, refresh = false, signal?: AbortSignal) {
    const saved = this.catalogs.get(connection.id)
    if (saved && !refresh) return saved
    const result = await fetchCatalog(connection.accessToken, combineSignals(signal, connection.signal),
      (input, init) => authenticatedFetch(this.fetcher, this.dependencies.connection, connection.id, input, init))
    // An inference cache miss may finish after an explicit listing. Only fill a still-cold cache.
    if (refresh || !this.catalogs.has(connection.id)) this.catalogs.set(connection.id, result)
    return result
  }

  private async resolve(connection: ProviderConnection, provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const selected = (await this.catalog(connection, false, signal)).find(item => item.id === model)
    if (!selected) throw siwcError('该模型当前未列入 ChatGPT 账号目录，请刷新模型列表。', 'SIWC_MODEL_UNAVAILABLE')
    const contextWindow = await this.dependencies.contextWindow?.(connection, selected)
    combineSignals(signal, connection.signal)?.throwIfAborted()
    if (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || contextWindow <= 0 ||
      selected.maxContextWindow !== undefined && contextWindow > selected.maxContextWindow)) {
      throw siwcError('上下文窗口必须是正整数，且不得超过此账号模型支持的最大窗口。', 'SIWC_INVALID_CONTEXT_WINDOW')
    }
    const replayScope = resolveReplayScope(this.dependencies.sessionScope ?? 'standalone', connection)
    // DSH must retain tool-update history for the first probe as well as supported calls.
    const supportsAdditions = connection.cacheSettings?.toolAdditions === true &&
      this.capabilities.isAllowed(replayScope, model, 'additional_tools')
    return {
      ...selected, provider, systemPromptUpdate: 'in-history',
      ...(supportsAdditions ? { toolUpdate: 'addition-only' as const } : {}),
      ...(contextWindow === undefined ? {} : { context: { contextWindow } }),
    }
  }

  private async resolveActiveConnection(prepared: ProviderConnection, optionsSignal?: AbortSignal): Promise<ProviderConnection> {
    if (prepared.activeGeneration === undefined && prepared.credentialGeneration === undefined && prepared.grantEpoch === undefined) {
      return prepared
    }
    const latest = await this.dependencies.connection(combineSignals(optionsSignal, prepared.signal))
    if (latest.id !== prepared.id || latest.accountId !== prepared.accountId ||
      (prepared.grantEpoch !== undefined && latest.grantEpoch !== prepared.grantEpoch) ||
      (prepared.activeGeneration !== undefined && latest.activeGeneration !== prepared.activeGeneration)) {
      throw siwcError('ChatGPT 连接已变更，请重新发起请求。', 'SIWC_CONNECTION_CHANGED')
    }
    return { ...prepared, ...latest, signal: combineSignals(prepared.signal, latest.signal) }
  }

  private filterEnhancements(replayScope: string, model: string, raw?: RequestEnhancements): RequestEnhancements | undefined {
    if (!raw) return undefined
    const next: RequestEnhancements = { ...raw }
    if (next.cacheOptions && !this.capabilities.isAllowed(replayScope, model, 'prompt_cache_options')) {
      next.cacheOptions = next.cacheOptions.cacheKey ? { cacheKey: next.cacheOptions.cacheKey } : undefined
    }
    if (!this.capabilities.isAllowed(replayScope, model, 'configuration_update')) next.configurationUpdate = false
    if (!this.capabilities.isAllowed(replayScope, model, 'additional_tools')) next.toolUpdate = undefined
    return next
  }

  private async *streamConnection(options: GenerateOptions<string>, prepared?: ProviderConnection): AsyncGenerator<StreamChunk> {
    const guard = startAuxiliaryGuard(options)
    const callSignal = guard ? combineSignals(options.signal, guard.signal) : options.signal
    let connection = prepared
    let stage: FailureStage = 'prepare'
    try {
      callSignal?.throwIfAborted()
      prepared?.signal?.throwIfAborted()
      connection = prepared
        ? await this.resolveActiveConnection(prepared, callSignal)
        : await this.dependencies.connection(callSignal)
      const signal = combineSignals(callSignal, connection.signal)
      const replayScope = resolveReplayScope(this.dependencies.sessionScope ?? 'standalone', connection)
      signal?.throwIfAborted()
      await this.dependencies.authorize(guard ? { ...options, signal } : options, connection)
      const model = (await this.catalog(connection, false, signal)).find(model => model.id === options.model)
      if (!model) throw siwcError('该模型当前未列入 ChatGPT 账号目录。', 'SIWC_MODEL_UNAVAILABLE')
      validateCapabilities(model, options)
      const sessionId = requestSessionId(this.dependencies.sessionScope ?? 'standalone', replayScope, options)
      const context: ReplayContext = {
        connectionId: connection.id, replayScope, model: options.model, sessionId, wireSessionId: sessionId,
        ...(connection.legacyConnectionId ? { legacyConnectionId: connection.legacyConnectionId } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      }
      const rawEnhancements = typeof this.dependencies.enhancements === 'function'
        ? this.dependencies.enhancements(options, connection) : this.dependencies.enhancements
      const useSocket = Boolean(options.sessionId) && this.dependencies.websocket !== false
      const baselineId = useSocket
        ? this.transport.baselineResponseId(connection.id, sessionId, connection.accessToken, connection.credentialGeneration)
        : undefined
      const confirmedResponseIds = baselineId !== undefined
        ? await this.dependencies.confirmedResponses?.({ ...options, signal }, context, undefined, new Set([baselineId]))
        : undefined
      signal?.throwIfAborted()
      const budget = createAttemptBudget()
      while (true) {
        stage = 'request'
        const enhancements = this.filterEnhancements(replayScope, options.model, rawEnhancements)
        const { body, identities } = await buildRequest(
          { ...options, signal }, context, this.dependencies.image, this.dependencies.imageAccess, enhancements,
        )
        let observedOutput = false
        let sentCapabilities: CapabilityProbe[] = []
        const onRequestBody = (wireBody: Record<string, unknown>) => {
          sentCapabilities = requestCapabilityProbes(wireBody)
        }
        try {
          stage = 'stream'
          const events = useSocket
            ? this.transport.stream({
                body, sessionId, connectionId: connection.id, accessToken: connection.accessToken,
                credentialGeneration: connection.credentialGeneration, signal, confirmedResponseIds,
                sessionKind: this.dependencies.sessionKind?.(options), budget, onRequestBody,
              })
            : this.httpEvents(body, sessionId, connection, signal, budget, onRequestBody)
          for await (const chunk of parseEvents(events, identities, context, signal)) {
            if (guard) {
              signal?.throwIfAborted()
              guard.check(chunk)
            }
            if (chunk.type === 'finish') {
              for (const {capability: cap} of sentCapabilities) {
                const previous = this.capabilities.status(replayScope, options.model, cap)
                this.capabilities.record(replayScope, options.model, cap, 'supported')
                if (previous === 'unknown') await this.dependencies.onCapability?.(options.model, cap, 'supported', connection)
              }
              if (guard) signal?.throwIfAborted()
              this.dependencies.onSuccess?.(connection)
            } else if (chunk.type !== 'usage') {
              observedOutput = true
            }
            yield chunk
          }
          break
        } catch (error) {
          let unsupportedMatched = false
          if (!observedOutput) {
            for (const {capability: cap} of sentCapabilities) {
              if (this.capabilities.recordError(replayScope, options.model, cap, error, sentCapabilities)) {
                unsupportedMatched = true
                await this.dependencies.onCapability?.(options.model, cap, 'unsupported', connection)
              }
            }
          }
          if (!observedOutput && unsupportedMatched && budget.sendsUsed < budget.maxSends && !signal?.aborted) {
            continue
          }
          throw error
        }
      }
    } catch (error) {
      // Only external cancellation is silent. The local guard aborts on real failures.
      if (!options.signal?.aborted && !connection?.signal?.aborted) warnFailure(options.purpose, stage, error)
      if (connection && error instanceof ProviderError) this.dependencies.onError?.(error, connection)
      throw error
    } finally {
      if (guard) clearTimeout(guard.timer)
    }
  }

  private http(body: Record<string, unknown>, headers: Record<string, string>, signal: AbortSignal | undefined, connectionId: string, budget?: AttemptBudget) {
    return authenticatedFetch(this.fetcher, this.dependencies.connection, connectionId,
      'https://api.openai.com/v1/responses', { method: 'POST', signal,
        headers: { ...headers, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body) }, budget)
  }

  private async *httpEvents(body: Record<string, unknown>, sessionId: string, connection: ProviderConnection, signal: AbortSignal | undefined, budget: AttemptBudget,
    onRequestBody?: (body: Record<string, unknown>) => void) {
    signal?.throwIfAborted()
    if (budget.sendsUsed >= budget.maxSends) throw siwcError('ChatGPT 请求重试次数已达上限。', 'SIWC_RETRY_EXHAUSTED')
    budget.sendsUsed++
    budget.attempt++
    onRequestBody?.(body)
    const response = await this.http(body, { ...attributionHeaders(), authorization: `Bearer ${connection.accessToken}`,
      'session-id': sessionId }, signal, connection.id, budget)
    await checkResponse(response)
    for await (const event of readResponseEvents(response, signal)) {
      yield event
    }
  }
}

type FailureStage = 'prepare' | 'request' | 'stream'
const warningPurposes = new Set(['session-title', 'compaction', 'timeline-report', 'auto-review'])
const warningCodes = new Set([
  'AUTH', 'QUOTA', 'EMPTY_RESPONSE', 'UNSUPPORTED_CONTENT',
  'SIWC_AUXILIARY_OUTPUT_LIMIT', 'SIWC_AUXILIARY_TIMEOUT', 'SIWC_CONNECTION_CHANGED',
  'SIWC_CONSENT_REQUIRED', 'SIWC_IMAGE_UNAVAILABLE', 'SIWC_INCOMPLETE', 'SIWC_INVALID_CATALOG',
  'SIWC_INVALID_STREAM', 'SIWC_MODEL_UNAVAILABLE', 'SIWC_PROVIDER_ERROR', 'SIWC_RETRY_EXHAUSTED',
  'SIWC_SOCKET_INTERRUPTED', 'SIWC_STREAM_INTERRUPTED', 'SIWC_TOOL_NAME_COLLISION', 'SIWC_UNKNOWN_TOOL',
  'SIWC_UNSUPPORTED_OUTPUT', 'SIWC_UNSUPPORTED_PARAMETER', 'SIWC_UNSUPPORTED_REASONING',
])

function warnFailure(purpose: string | undefined, stage: FailureStage, error: unknown) {
  try {
    const code = error instanceof LlmError ? error.code : 'UNKNOWN'
    if (code === 'ABORTED' || (error instanceof Error && error.name === 'AbortError')) return
    const label = purpose === undefined ? 'conversation' : warningPurposes.has(purpose) ? purpose : 'other'
    console.warn(`[chatgpt-siwc] purpose=${label} stage=${stage} code=${warningCodes.has(code) ? code : 'UNKNOWN'}`)
  } catch { /* A warning must never replace the original failure. */ }
}

// SIWC has no wire limit for these DSH calls. Bound generated content locally,
// approximating a token by four UTF-8 bytes, never exceeding the purpose ceiling.
function startAuxiliaryGuard(options: GenerateOptions<string>) {
  const limits = auxiliaryLimits(options.purpose)
  if (!limits) return
  const maxBytes = 4 * Math.min(options.maxTokens ?? limits.maxTokens, limits.maxTokens)
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(siwcError('ChatGPT 辅助请求超时。', 'SIWC_AUXILIARY_TIMEOUT'))
  }, limits.timeoutMs)
  timer.unref()
  // Final blocks can revise streamed reasoning. Check both views without double charging.
  let streamed = 0
  let finalized = 0
  function check(chunk: StreamChunk) {
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') streamed += Buffer.byteLength(chunk.text)
    else if (chunk.type === 'tool-call-delta') streamed += Buffer.byteLength(chunk.argumentsDelta)
    else if (chunk.type === 'block-end') {
      const block = chunk.block
      if (block.type === 'text' || block.type === 'reasoning') finalized += Buffer.byteLength(block.text)
      else if (block.type === 'tool-call') finalized += Buffer.byteLength(block.arguments)
    }
    if (streamed > maxBytes || finalized > maxBytes) {
      const error = siwcError('ChatGPT 辅助请求输出超过本地上限。', 'SIWC_AUXILIARY_OUTPUT_LIMIT')
      controller.abort(error)
      throw error
    }
  }
  return { signal: controller.signal, timer, check }
}

function validateCapabilities(model: CatalogModel, options: GenerateOptions<string>): void {
  if (options.reasoningEffort && model.reasoning && !model.reasoning.efforts.some(effort => effort.id === options.reasoningEffort)) {
    throw siwcError('所选推理强度未列入该账号的模型能力。', 'SIWC_UNSUPPORTED_REASONING')
  }
  if (model.imageInput === false && options.messages.some(message => message.content.some(block => block.type === 'image' && !block.offloaded))) {
    throw new LlmError('该账号目录声明所选模型不支持图片输入。', 'UNSUPPORTED_CONTENT')
  }
}

function combineSignals(first?: AbortSignal, second?: AbortSignal): AbortSignal | undefined {
  const signals = [first, second].filter((signal): signal is AbortSignal => signal !== undefined)
  return signals.length ? AbortSignal.any(signals) : undefined
}
