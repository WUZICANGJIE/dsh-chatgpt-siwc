import { createHash } from 'node:crypto'
import WebSocket from 'ws'
import { checkResponse } from '../errors.js'
import { classifyWireEvent } from '../events.js'
import { readResponseEvents } from '../sse.js'
import { SessionPool } from './pool.js'
import { connectSocket, probeSocket, protectSocket, socketEvents, SocketInterrupted, startHeartbeat } from './socket.js'
import { createAttemptBudget } from './types.js'
import type { AttemptBudget, Baseline, DisconnectDiagnostic, Session, TransportDecision, TransportOptions, TransportRequest, WireEvent } from './types.js'

export { createAttemptBudget } from './types.js'
export type { AttemptBudget, TransportDecision, TransportOptions, TransportRequest, WireEvent, SocketFactory, ConnectionDiagnostic, ConnectionCause, DisconnectCause, DisconnectDiagnostic } from './types.js'

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}
function resolveToJson(value: unknown, key: string): unknown {
  if (value !== null && (typeof value === 'object' || typeof value === 'function' || typeof value === 'bigint')) {
    const toJSON = (value as { toJSON?: unknown }).toJSON
    if (typeof toJSON === 'function') return toJSON.call(value, key)
  }
  return value
}
function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {value, enumerable: true, configurable: true, writable: true})
  } else {
    target[key] = value
  }
}
function sortEntries(entries: [string, string][]): string {
  for (let i = 1; i < entries.length; i++) {
    if (entries[i - 1][0] > entries[i][0]) {
      entries.sort((a, b) => (a[0] < b[0] ? -1 : 1))
      break
    }
  }
  let out = ''
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) out += ','
    out += entries[i][1]
  }
  return out
}
function normalizeForJson(value: unknown, key: string, stack: unknown[], allowToJson = true): unknown {
  if (allowToJson) value = resolveToJson(value, key)
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Number) return Number(value)
  if (value instanceof String) return String(value)
  if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value)
  if (stack.includes(value)) throw new TypeError('Converting circular structure to JSON')
  stack.push(value)
  try {
    if (Array.isArray(value)) {
      const len = value.length
      const out = new Array(len)
      for (let i = 0; i < len; i++) out[i] = normalizeForJson(value[i], String(i), stack, true)
      return out
    }
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    let out: Record<string, unknown> = {}
    let sorted = true
    let prevKey = ''
    let count = 0
    for (let i = 0; i < keys.length; i++) {
      const prop = keys[i]
      const entry = normalizeForJson(record[prop], prop, stack, true)
      if (entry === undefined) continue
      if (count > 0 && prevKey > prop) sorted = false
      prevKey = prop
      count++
      setOwnProperty(out, prop, entry)
    }
    if (!sorted) {
      const sortedOut: Record<string, unknown> = {}
      const outKeys = Object.keys(out).sort()
      for (let i = 0; i < outKeys.length; i++) {
        const prop = outKeys[i]
        setOwnProperty(sortedOut, prop, out[prop])
      }
      out = sortedOut
    }
    return out
  } finally {
    stack.pop()
  }
}
function stringifyCanonical(value: unknown, key: string, stack: unknown[], allowToJson = true): string | undefined {
  return JSON.stringify(normalizeForJson(value, key, stack, allowToJson))
}
function fingerprint(value: unknown, key = ''): string {
  return sha256(stringifyCanonical(value, key, []) ?? 'null')
}
function sessionKey(connectionId: string, sessionId: string, accessToken: string, credentialGeneration?: number) {
  const group = JSON.stringify([connectionId, sessionId])
  const credential = sha256(accessToken)
  const key = credentialGeneration === undefined ? `${group}\0${credential}` : `${group}\0${credential}\0${credentialGeneration}`
  return {group, credential, key}
}
function fullBody(body: Record<string, unknown>): Record<string, unknown> {
  const {stream: _stream, background: _background, previous_response_id: _previous, ...rest} = body
  return {...rest, store: false}
}
interface RequestSnapshot {
  readonly signature: string
  readonly hashes: readonly string[]
  wsWirePayload(previousResponseId?: string, offset?: number): string
  wsObservedJson(previousResponseId?: string, offset?: number): string
  httpJson(): string
}
function snapshotRequest(rawBody: Record<string, unknown>): RequestSnapshot {
  const full = fullBody(rawBody)
  const stack: unknown[] = []
  const keys = Object.keys(full)
  const wsWireParts: string[] = []
  const bodyParts: string[] = []
  const semanticEntries: [string, string][] = []
  let hasInputArray = false
  let itemJsons: string[] = []
  let hashes: string[] = []
  let rawInputJson: string | undefined

  for (let i = 0; i < keys.length; i++) {
    const prop = keys[i]
    if (prop === 'input') {
      const inputVal = resolveToJson(full.input, 'input')
      if (Array.isArray(inputVal)) {
        hasInputArray = true
        const len = inputVal.length
        itemJsons = new Array(len)
        hashes = new Array(len)
        stack.push(inputVal)
        try {
          for (let j = 0; j < len; j++) {
            const itemJson = stringifyCanonical(inputVal[j], String(j), stack) ?? 'null'
            itemJsons[j] = itemJson
            hashes[j] = sha256(itemJson)
          }
        } finally {
          stack.pop()
        }
      } else {
        rawInputJson = stringifyCanonical(inputVal, 'input', stack, false)
      }
      continue
    }
    if (prop === 'prompt_cache_options') {
      const opts = resolveToJson(full.prompt_cache_options, 'prompt_cache_options')
      if (opts !== null && typeof opts === 'object' && !Array.isArray(opts) &&
        !(opts instanceof Number) && !(opts instanceof String) && !(opts instanceof Boolean)) {
        const record = opts as Record<string, unknown>
        const optKeys = Object.keys(record)
        const optWire: string[] = []
        const optSemantic: [string, string][] = []
        stack.push(record)
        try {
          for (let j = 0; j < optKeys.length; j++) {
            const ok = optKeys[j]
            const serialized = stringifyCanonical(record[ok], ok, stack)
            if (serialized === undefined) continue
            const pair = `${JSON.stringify(ok)}:${serialized}`
            optWire.push(pair)
            if (ok !== 'comparison_response_id') optSemantic.push([ok, pair])
          }
        } finally {
          stack.pop()
        }
        const wirePair = `"prompt_cache_options":{${optWire.join(',')}}`
        wsWireParts.push(wirePair)
        bodyParts.push(wirePair)
        if (optSemantic.length > 0) semanticEntries.push(['prompt_cache_options', `"prompt_cache_options":{${sortEntries(optSemantic)}}`])
      } else {
        const serialized = stringifyCanonical(opts, 'prompt_cache_options', stack, false)
        if (serialized !== undefined) {
          const pair = `"prompt_cache_options":${serialized}`
          wsWireParts.push(pair)
          bodyParts.push(pair)
          semanticEntries.push(['prompt_cache_options', pair])
        }
      }
      continue
    }
    const serialized = stringifyCanonical(full[prop], prop, stack)
    if (serialized === undefined) continue
    const pair = `${JSON.stringify(prop)}:${serialized}`
    if (prop !== 'type') wsWireParts.push(pair)
    bodyParts.push(pair)
    semanticEntries.push([prop, pair])
  }

  const signature = sha256(`{${sortEntries(semanticEntries)}}`)
  const wsWireFields = wsWireParts.join(',')
  const bodyFields = bodyParts.join(',')
  const fullInputSuffix = () => hasInputArray
    ? `,"input":[${itemJsons.join(',')}]`
    : rawInputJson !== undefined ? `,"input":${rawInputJson}` : ''

  return {
    signature,
    hashes,
    wsWirePayload(previousResponseId?: string, offset = 0): string {
      if (previousResponseId !== undefined) {
        return `{"type":"response.create",${wsWireFields},"previous_response_id":${JSON.stringify(previousResponseId)},"input":[${itemJsons.slice(offset).join(',')}]}`
      }
      return `{"type":"response.create",${wsWireFields}${fullInputSuffix()}}`
    },
    wsObservedJson(previousResponseId?: string, offset = 0): string {
      if (previousResponseId !== undefined) {
        return `{${bodyFields},"previous_response_id":${JSON.stringify(previousResponseId)},"input":[${itemJsons.slice(offset).join(',')}]}`
      }
      return `{${bodyFields}${fullInputSuffix()}}`
    },
    httpJson(): string {
      return `{${bodyFields}${fullInputSuffix()},"stream":true}`
    },
  }
}
function failureCode(event: WireEvent): string | undefined {
  const response = event.response as WireEvent | undefined
  const error = (event.error ?? response?.error) as WireEvent | undefined
  return typeof error?.code === 'string' ? error.code : typeof event.code === 'string' ? event.code : undefined
}

function decide(cold: boolean, previous: Baseline | undefined, confirmed: ReadonlySet<string> | undefined,
  signature: string, hashes: readonly string[]): TransportDecision {
  if (cold) return {mode: 'ws-full', reason: 'cold-connection'}
  if (!previous) return {mode: 'ws-full', reason: 'no-baseline'}
  if (!confirmed?.has(previous.responseId)) return {mode: 'ws-full', reason: 'unconfirmed-response'}
  if (previous.settings !== signature) return {mode: 'ws-full', reason: 'settings-changed'}
  for (let index = 0; index < previous.items.length; index++) {
    if (index >= hashes.length || hashes[index] !== previous.items[index]) {
      return {mode: 'ws-full', reason: 'prefix-changed', firstDifference: index}
    }
  }
  return {mode: 'ws-incremental', reason: 'continued'}
}
function notifyRequestBody(request: TransportRequest, json: () => string): void {
  if (!request.onRequestBody) return
  try {
    request.onRequestBody(JSON.parse(json()) as Record<string, unknown>)
  } catch { /* Observation is independent of transport. */ }
}
function notifyDecision(request: TransportRequest, decision: TransportDecision, pool: SessionPool, session: Session): void {
  if (!request.onDecision) return
  // Diagnostic observers cannot change request delivery or retry behavior.
  try { request.onDecision({...decision, connection: pool.connection(session)}) } catch { /* Observation is independent of transport. */ }
}
function notifyDisconnect(request: TransportRequest, disconnect: () => DisconnectDiagnostic): void {
  if (!request.onDisconnect) return
  try { request.onDisconnect(disconnect()) } catch { /* Observation is independent of transport. */ }
}
function notifyTiming(
  request: TransportRequest,
  stage: 'handshake-start' | 'handshake-end' | 'request-sent' | 'first-event',
): void {
  if (!request.onTiming) return
  try { request.onTiming(stage, Date.now()) } catch { /* Observation is independent of transport. */ }
}

export class ResponsesTransport {
  private readonly pool: SessionPool
  private readonly socketFactory: NonNullable<TransportOptions['socketFactory']>
  private readonly lifetime = new AbortController()
  private consecutiveFailures = 0
  private cooldownUntil = 0
  private probing = false
  constructor(private readonly options: TransportOptions) {
    this.pool = new SessionPool(options.maxIdle, options.idleMs, options.maxAgeMs, options.hardLimitMs)
    this.socketFactory = options.socketFactory ?? connectSocket
  }
  dispose(): void { this.lifetime.abort(); this.pool.dispose() }
  invalidate(connectionId?: string): void { this.pool.invalidate(connectionId) }
  notifyNetworkChange(): void { this.pool.notifyNetworkChange(); this.cooldownUntil = 0 }
  baselineResponseId(connectionId: string, sessionId: string, accessToken: string, credentialGeneration?: number): string | undefined {
    return this.pool.baselineResponseId(sessionKey(connectionId, sessionId, accessToken, credentialGeneration).key)
  }
  private recordCooldownFailure(): void {
    this.consecutiveFailures++
    const base = this.options.cooldownBaseMs ?? 30_000
    const max = this.options.cooldownMaxMs ?? 5 * 60_000
    this.cooldownUntil = Date.now() + Math.min(max, base * 2 ** (this.consecutiveFailures - 1))
  }

  async *stream(request: TransportRequest): AsyncGenerator<WireEvent> {
    const signal = request.signal ? AbortSignal.any([this.lifetime.signal, request.signal]) : this.lifetime.signal
    signal.throwIfAborted()
    const baseHeaders = typeof this.options.headers === 'function' ? this.options.headers() : this.options.headers
    const headers = {...baseHeaders, authorization: `Bearer ${request.accessToken}`, 'session-id': request.sessionId}
    const budget = request.budget ?? createAttemptBudget()
    const {group, credential, key} = sessionKey(request.connectionId, request.sessionId, request.accessToken, request.credentialGeneration)
    const session = this.pool.acquire(key, group, request.connectionId, credential, request.sessionKind, request.credentialGeneration)
    let completed = false, observed = false, probing = false, handshakeSucceeded = false, attemptEvents = 0
    let lastEventType: string | undefined, lastEventSequence: number | undefined
    let snapshot: RequestSnapshot | undefined
    try {
      try {
        let cold = session.socket?.readyState !== WebSocket.OPEN
        if (!cold) {
          const age = this.pool.socketAge(session)
          const probeIdleMs = this.options.probeIdleMs ?? 30_000
          const idleExceeded = session.acquisition.idleMs !== undefined && session.acquisition.idleMs >= probeIdleMs
          const epochChanged = session.networkEpoch !== undefined && session.networkEpoch !== this.pool.currentNetworkEpoch
          if (session.needsProbe || epochChanged || idleExceeded || age?.skewed) {
            const healthy = await probeSocket(session.socket!, this.options.pongTimeoutMs ?? 10_000, signal)
            signal.throwIfAborted()
            if (!healthy) {
              session.cleanupSocket?.()
              session.cleanupSocket = undefined
              const oldSocket = session.socket
              session.socket = undefined
              session.baseline = undefined
              oldSocket?.on('error', () => {})
              oldSocket?.terminate()
              session.failureCause = 'health-check-failed'
              session.acquisition = {state: 'new', cause: 'health-check-failed',
                ...(session.acquisition.idleMs === undefined ? {} : {idleMs: session.acquisition.idleMs})}
              cold = true
            } else {
              session.needsProbe = false
              session.networkEpoch = this.pool.currentNetworkEpoch
              session.lastPongAt = Date.now()
            }
          }
        }
        if (cold) {
          session.baseline = undefined
          if (this.probing || (this.consecutiveFailures > 0 && Date.now() < this.cooldownUntil)) {
            yield* this.streamHttp(request, session, headers, signal, budget, 'ws-cooldown')
            return
          }
          if (budget.handshakesUsed >= budget.maxHandshakes) throw new SocketInterrupted({cause: 'handshake-failed'})
          if (this.consecutiveFailures > 0) { this.probing = true; probing = true }
          budget.handshakesUsed++
          notifyTiming(request, 'handshake-start')
          let rawSocket: WebSocket
          try {
            rawSocket = await this.socketFactory(headers, signal)
          } catch (err) {
            if (probing) { this.probing = false; probing = false }
            if (!signal.aborted) this.recordCooldownFailure()
            throw err
          }
          handshakeSucceeded = true
          notifyTiming(request, 'handshake-end')
          const socket = protectSocket(rawSocket)
          if (!this.pool.attachSocket(session, socket)) throw new SocketInterrupted({cause: 'remote-closed'})
          session.cleanupSocket = startHeartbeat(socket, this.options.pingIntervalMs ?? 30_000, this.options.pongTimeoutMs ?? 10_000, () => {
            if (session.socket !== socket) return
            session.failureCause = 'health-check-failed'
            session.baseline = undefined
            socket.on('error', () => {})
            socket.terminate()
          })
        }
        signal.throwIfAborted()
        if (session.stale && session.failureCause !== 'credential-rotated') throw new SocketInterrupted({cause: 'remote-closed'})
        snapshot = snapshotRequest(request.body)
        const previous = session.baseline
        let decision = decide(cold, previous, request.confirmedResponseIds, snapshot.signature, snapshot.hashes)
        let previousResponseId = decision.mode === 'ws-incremental' && previous ? previous.responseId : undefined
        let offset = previousResponseId !== undefined && previous ? previous.items.length : 0
        session.baseline = undefined
        for (let attempt = 0; attempt < 2; attempt++) {
          if (budget.sendsUsed >= budget.maxSends) throw new SocketInterrupted({cause: 'send-failed'})
          let restart = false
          attemptEvents = 0
          lastEventType = undefined
          lastEventSequence = undefined
          budget.sendsUsed++
          budget.attempt++
          const wirePayload = snapshot.wsWirePayload(previousResponseId, offset)
          notifyDecision(request, decision, this.pool, session)
          notifyRequestBody(request, () => snapshot!.wsObservedJson(previousResponseId, offset))
          notifyTiming(request, 'request-sent')
          for await (const event of socketEvents(session.socket!, wirePayload, signal, this.options.timeoutMs ?? 300_000)) {
            if (attemptEvents === 0) notifyTiming(request, 'first-event')
            attemptEvents++
            if (attemptEvents === 1) {
              this.consecutiveFailures = 0
              this.cooldownUntil = 0
              if (probing) { this.probing = false; probing = false }
            }
            this.pool.checkRotation(session)
            if (typeof event.type === 'string' && /^[a-zA-Z0-9._:-]{1,96}$/.test(event.type)) lastEventType = event.type
            lastEventSequence = typeof event.sequence_number === 'number' && Number.isSafeInteger(event.sequence_number) && event.sequence_number >= 0
              ? event.sequence_number : attemptEvents
            const code = failureCode(event)
            if (code === 'websocket_connection_limit_reached') {
              session.retireRequested = true
              session.failureCause = 'connection-limit'
              session.baseline = undefined
              if (!observed && budget.sendsUsed < budget.maxSends) {
                throw new SocketInterrupted({cause: 'connection-limit', lastEventType, lastEventSequence})
              }
              notifyDisconnect(request, () => ({cause: 'connection-limit',
                ...(lastEventType === undefined ? {} : {lastEventType}),
                ...(lastEventSequence === undefined ? {} : {lastEventSequence})}))
              yield event
              return
            }
            if (code === 'previous_response_not_found' && !observed && attempt === 0 && previousResponseId !== undefined &&
              budget.previousResponseRecoveriesUsed < budget.maxPreviousResponseRecoveries && budget.sendsUsed < budget.maxSends) {
              budget.previousResponseRecoveriesUsed++
              previousResponseId = undefined
              offset = 0
              decision = {mode: 'ws-full', reason: 'previous-response-missing'}
              restart = true
              break
            }
            const classification = classifyWireEvent(event)
            if (classification.category === 'failed') { yield event; return }
            observed ||= classification.emitsOutput
            if (classification.category === 'completed') {
              completed = true
              this.remember(session, event, snapshot.signature, snapshot.hashes)
            }
            yield event
          }
          if (restart) continue
          if (!completed) throw new SocketInterrupted({cause: 'remote-closed', lastEventType, lastEventSequence})
          return
        }
      } catch (error) {
        if (probing) { this.probing = false; probing = false }
        signal.throwIfAborted()
        this.pool.checkRotation(session)
        const invalidated = session.stale && session.failureCause !== 'credential-rotated'
        if (error instanceof SocketInterrupted) {
          if (handshakeSucceeded && attemptEvents === 0 && !invalidated) this.recordCooldownFailure()
          const fallbackCause = session.socket ? 'remote-closed' : 'handshake-failed'
          const specialCause = session.failureCause === 'health-check-failed' || session.failureCause === 'connection-limit'
            ? session.failureCause : undefined
          const cause = specialCause ?? error.disconnect?.cause ?? (session.failureCause === 'socket-error' ? 'socket-error' : fallbackCause)
          const closeCode = error.disconnect?.closeCode ?? session.closeCode
          const eventType = error.disconnect?.lastEventType ?? lastEventType
          const eventSequence = error.disconnect?.lastEventSequence ?? lastEventSequence
          session.failureCause = cause
          if (closeCode !== undefined) session.closeCode = closeCode
          notifyDisconnect(request, () => ({cause, ...(closeCode === undefined ? {} : {closeCode}),
            ...(eventType === undefined ? {} : {lastEventType: eventType}),
            ...(eventSequence === undefined ? {} : {lastEventSequence: eventSequence})}))
        }
        if (observed || !(error instanceof SocketInterrupted) || invalidated || budget.sendsUsed >= budget.maxSends) throw error
        // No content or tools have reached DSH, so HTTP can safely send the full input.
        session.cleanupSocket?.()
        session.cleanupSocket = undefined
        session.socket?.terminate()
        session.socket = undefined
        session.baseline = undefined
        const reason = session.failureCause === 'connection-limit' ? 'connection-limit' : 'socket-fallback'
        yield* this.streamHttp(request, session, headers, signal, budget, reason, snapshot)
      }
    } finally {
      if (probing) this.probing = false
      this.pool.release(session, completed && !signal.aborted, signal.aborted ? 'cancelled' : 'request-failed')
    }
  }
  private async *streamHttp(
    request: TransportRequest, session: Session, headers: Record<string, string>,
    signal: AbortSignal, budget: AttemptBudget, reason: 'socket-fallback' | 'ws-cooldown' | 'connection-limit',
    snapshot?: RequestSnapshot,
  ): AsyncGenerator<WireEvent> {
    if (budget.sendsUsed >= budget.maxSends) throw new SocketInterrupted({cause: 'send-failed'})
    const httpJson = snapshot
      ? snapshot.httpJson()
      : JSON.stringify({...fullBody(request.body), stream: true, store: false})
    const body = JSON.parse(httpJson) as Record<string, unknown>
    budget.sendsUsed++
    budget.attempt++
    notifyDecision(request, {mode: 'http-fallback', reason}, this.pool, session)
    notifyRequestBody(request, () => httpJson)
    notifyTiming(request, 'request-sent')
    const response = await this.options.http(body, headers, signal, request.connectionId, budget)
    await checkResponse(response)
    let firstEvent = true
    for await (const event of readResponseEvents(response, signal)) {
      if (firstEvent) { firstEvent = false; notifyTiming(request, 'first-event') }
      yield event
    }
  }
  private remember(session: Session, event: WireEvent, settings: string, input: readonly string[]): void {
    try {
      const response = event.response as WireEvent | undefined
      if (response?.status !== 'completed' || typeof response.id !== 'string' || !Array.isArray(response.output)) return
      const items: string[] = new Array(input.length + response.output.length)
      for (let i = 0; i < input.length; i++) items[i] = input[i]
      for (let i = 0; i < response.output.length; i++) items[input.length + i] = fingerprint(response.output[i], String(input.length + i))
      session.baseline = {responseId: response.id, settings, items}
    } catch {
      session.baseline = undefined
    }
  }
}
