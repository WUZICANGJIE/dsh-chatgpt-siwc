import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import WebSocket, {WebSocketServer} from 'ws'
import { ChatGPTSiwcAdapter } from '../src/provider/adapter.js'
import { createAttemptBudget, ResponsesTransport, type DisconnectDiagnostic, type TransportOptions, type TransportRequest, type TransportDecision, type WireEvent } from '../src/provider/transport/index.js'
import { authenticatedFetch } from '../src/provider/http.js'
import { socketEvents, SocketInterrupted } from '../src/provider/transport/socket.js'

type Server = Awaited<ReturnType<typeof fixture>>
const input = [{role: 'user', content: 'hello'}]
const output = [{type: 'message', id: 'msg-one', role: 'assistant', content: [{type: 'output_text', text: 'OK', annotations: []}]}]
const completed = (id = 'resp-one', items = output): WireEvent => ({type: 'response.completed', response: {id, status: 'completed', output: items}})
const body = (items: unknown[] = input) => ({model: 'fixture-model', store: false, stream: true, input: items, tools: []})
const request = (overrides: Partial<TransportRequest> = {}): TransportRequest => ({body: body(), sessionId: 'session-one', connectionId: 'connection-one', accessToken: 'fixture-access', ...overrides})
async function collect(events: AsyncIterable<WireEvent>): Promise<WireEvent[]> { const result = []; for await (const event of events) result.push(event); return result }

async function fixture(handler: (socket: WebSocket, request: Record<string, unknown>) => void) {
  const server = new WebSocketServer({port: 0, host: '127.0.0.1'})
  try { await once(server, 'listening') }
  catch (error) { server.close(); throw error }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Local server did not start')
  const headers: Record<string, unknown>[] = []
  const messages: Record<string, unknown>[] = []
  const clients: WebSocket[] = []
  let connections = 0
  server.on('connection', (socket, incoming) => {
    connections++
    headers.push(incoming.headers)
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>
      messages.push(message)
      handler(socket, message)
    })
  })
  const socketFactory: NonNullable<TransportOptions['socketFactory']> = async (headers, signal) => {
    const socket = new WebSocket(`ws://127.0.0.1:${address.port}`, {headers})
    clients.push(socket)
    const cancel = () => socket.terminate()
    signal?.addEventListener('abort', cancel, {once: true})
    try { await once(socket, 'open'); return socket }
    catch { socket.on('error', () => {}); throw new SocketInterrupted() }
    finally { signal?.removeEventListener('abort', cancel) }
  }
  return {headers, messages, clients, socketFactory, connections: () => connections, async close() {
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }}
}
function transport(server: Server, options: Partial<TransportOptions> = {}) {
  return new ResponsesTransport({socketFactory: server.socketFactory, http: async () => { throw new Error('Unexpected HTTP fallback') }, ...options})
}
function sse(event: WireEvent): Response { return new Response(`data: ${JSON.stringify(event)}\n\n`, {headers: {'content-type': 'text/event-stream'}}) }

test('reuses a socket and sends incremental input only after durable confirmation', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  const wire = transport(server, {headers: {'x-fixture-attribution': 'test'}})
  const decisions: TransportDecision[] = []
  try {
    await collect(wire.stream(request({onDecision: decision => decisions.push(decision)})))
    const extra = {role: 'user', content: 'continue'}
    await collect(wire.stream(request({body: body([...input, ...output, extra]), confirmedResponseIds: new Set(['resp-one']), onDecision: decision => decisions.push(decision)})))
    assert.deepEqual(decisions.map(({connection: _connection, ...decision}) => decision), [{mode: 'ws-full', reason: 'cold-connection'}, {mode: 'ws-incremental', reason: 'continued'}])
    assert.equal(decisions[0].connection?.state, 'new')
    assert.equal(decisions[0].connection?.cause, 'first-use')
    assert.equal(decisions[1].connection?.state, 'reused')
    assert.equal(typeof decisions[1].connection?.ageMs, 'number')
    assert.equal(server.connections(), 1)
    assert.equal(server.headers[0]['session-id'], 'session-one')
    assert.equal(server.headers[0].authorization, 'Bearer fixture-access')
    assert.equal(server.headers[0]['x-fixture-attribution'], 'test')
    assert.equal(server.messages[0].type, 'response.create')
    assert.equal('stream' in server.messages[0], false)
    assert.equal(server.messages[0].store, false)
    assert.equal(server.messages[1].previous_response_id, 'resp-one')
    assert.deepEqual(server.messages[1].input, [extra])
  } finally { wire.dispose(); await server.close() }
})

test('unconfirmed responses and changed context or settings send full input', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  const wire = transport(server)
  const decisions: TransportDecision[] = []
  try {
    await collect(wire.stream(request()))
    const history = [...input, ...output, {role: 'user', content: 'more'}]
    await collect(wire.stream(request({body: body(history), onDecision: decision => decisions.push(decision)})))
    assert.equal('previous_response_id' in server.messages[1], false)
    await collect(wire.stream(request({body: {...body(history), tools: [{type: 'namespace', name: 'changed', tools: []}]}, confirmedResponseIds: new Set(['resp-one']), onDecision: decision => decisions.push(decision)})))
    assert.equal('previous_response_id' in server.messages[2], false)
    assert.deepEqual(server.messages[2].input, history)
    assert.deepEqual(decisions.map(({connection: _connection, ...decision}) => decision), [{mode: 'ws-full', reason: 'unconfirmed-response'}, {mode: 'ws-full', reason: 'settings-changed'}])
  } finally { wire.dispose(); await server.close() }
})

test('credential changes and concurrent calls use separate sockets', async () => {
  const server = await fixture(socket => { setTimeout(() => socket.send(JSON.stringify(completed())), 15) })
  const wire = transport(server)
  try {
    await Promise.all([collect(wire.stream(request())), collect(wire.stream(request()))])
    assert.equal(server.connections(), 2)
    await collect(wire.stream(request({accessToken: 'fixture-rotated'})))
    assert.equal(server.connections(), 3)
    assert.equal(server.headers[2].authorization, 'Bearer fixture-rotated')
    await collect(wire.stream(request({connectionId: 'connection-two'})))
    assert.equal(server.connections(), 4)
  } finally { wire.dispose(); await server.close() }
})

test('missing previous response retries full input once on the same socket', async () => {
  const server = await fixture((socket, message) => {
    socket.send(JSON.stringify(message.previous_response_id
      ? {type: 'error', error: {code: 'previous_response_not_found'}} : completed()))
  })
  const wire = transport(server)
  const decisions: TransportDecision[] = []
  const sentBodies: Record<string, unknown>[] = []
  const onRequestBody = (payload: Record<string, unknown>) => { sentBodies.push(payload); throw new Error('observer') }
  try {
    await collect(wire.stream(request({onRequestBody})))
    const history = [...input, ...output, {role: 'user', content: 'more'}]
    await collect(wire.stream(request({onRequestBody, body: body(history), confirmedResponseIds: new Set(['resp-one']), onDecision: decision => decisions.push(decision)})))
    assert.deepEqual(decisions.map(({connection: _connection, ...decision}) => decision), [{mode: 'ws-incremental', reason: 'continued'}, {mode: 'ws-full', reason: 'previous-response-missing'}])
    assert.equal(server.messages.length, 3)
    assert.equal(server.messages[1].previous_response_id, 'resp-one')
    assert.equal('previous_response_id' in server.messages[2], false)
    assert.deepEqual(server.messages[2].input, history)
    assert.deepEqual(sentBodies.map(payload => payload.input), [input, history.slice(input.length + output.length), history])
    assert.equal(sentBodies[1].previous_response_id, 'resp-one')
    assert.equal('previous_response_id' in sentBodies[2], false)
  } finally { wire.dispose(); await server.close() }
})

test('connection failure before output falls back to one full HTTP request', async () => {
  const server = await fixture(socket => socket.terminate())
  let http = 0
  const decisions: TransportDecision[] = []
  const sentBodies: Record<string, unknown>[] = []
  const wire = transport(server, {http: async (payload, headers) => {
    http++
    assert.equal(payload.stream, true)
    assert.equal(payload.store, false)
    assert.equal('previous_response_id' in payload, false)
    assert.deepEqual(payload.input, input)
    assert.equal(headers['session-id'], 'session-one')
    return sse(completed())
  }})
  try {
    const events = await collect(wire.stream(request({onRequestBody: payload => { sentBodies.push(payload); throw new Error('observer') }, onDecision: decision => decisions.push(decision)})))
    assert.deepEqual(decisions.map(({connection: _connection, ...decision}) => decision), [{mode: 'ws-full', reason: 'cold-connection'}, {mode: 'http-fallback', reason: 'socket-fallback'}])
    assert.equal(http, 1)
    assert.equal(sentBodies.length, 2)
    assert.deepEqual(sentBodies.map(payload => payload.input), [input, input])
    assert.equal('stream' in sentBodies[0], false)
    assert.equal(sentBodies[1].stream, true)
    assert.equal(events.at(-1)?.type, 'response.completed')
  } finally { wire.dispose(); await server.close() }
})

test('handshake failure and pre-output placeholder interruption fall back once while output interruption does not replay', async () => {
  const wire = new ResponsesTransport({socketFactory: async () => { throw new SocketInterrupted() }, http: async () => sse(completed())})
  try { assert.equal((await collect(wire.stream(request()))).at(-1)?.type, 'response.completed') }
  finally { wire.dispose() }
  let placeholderHttp = 0
  const placeholderDisconnects: {cause: string; closeCode?: number; lastEventType?: string; lastEventSequence?: number}[] = []
  const placeholderServer = await fixture(socket => {
    socket.send(JSON.stringify({type: 'response.created', sequence_number: 1, response: {id: 'resp-placeholder', status: 'in_progress'}}))
    socket.send(JSON.stringify({type: 'response.output_item.added', sequence_number: 2, output_index: 0, item: {type: 'reasoning', id: 'rs-placeholder', summary: []}}))
    socket.send(JSON.stringify({type: 'response.reasoning_summary_text.delta', sequence_number: 3, output_index: 0, delta: ''}))
    socket.send(JSON.stringify({type: 'response.output_item.done', sequence_number: 4, output_index: 0, item: {type: 'reasoning', id: 'rs-placeholder', encrypted_content: 'enc-placeholder', summary: []}}))
    socket.send(JSON.stringify({type: 'response.output_text.delta', sequence_number: 5, output_index: 1, content_index: 0, delta: ''}))
    socket.send(JSON.stringify({type: 'response.output_item.done', sequence_number: 6, output_index: 1, item: {type: 'message', id: 'msg-empty', role: 'assistant', content: []}}))
    setTimeout(() => socket.close(1001), 5)
  })
  const placeholderTransport = transport(placeholderServer, {http: async () => { placeholderHttp++; return sse(completed('resp-recovered')) }})
  try {
    const events = await collect(placeholderTransport.stream(request({onDisconnect: info => placeholderDisconnects.push(info)})))
    assert.equal(placeholderHttp, 1)
    assert.equal(events.at(-1)?.type, 'response.completed')
    assert.deepEqual(placeholderDisconnects, [{cause: 'remote-closed', closeCode: 1001, lastEventType: 'response.output_item.done', lastEventSequence: 6}])
  } finally { placeholderTransport.dispose(); await placeholderServer.close() }
  let http = 0
  const disconnects: {cause: string; lastEventType?: string; lastEventSequence?: number}[] = []
  const server = await fixture((socket, message) => {
    if (message.model === 'error') socket.send(JSON.stringify({type: 'response.failed', response: {error: {code: 'subscription_sharing_usage_limit_exceeded'}}}))
    else { socket.send(JSON.stringify({type: 'response.output_text.delta', delta: 'visible'})); setTimeout(() => socket.terminate(), 5) }
  })
  const active = transport(server, {http: async () => { http++; return sse(completed()) }})
  try {
    const failed = await collect(active.stream(request({body: {...body(), model: 'error'}})))
    assert.equal(failed.at(-1)?.type, 'response.failed')
    await assert.rejects(collect(active.stream(request({onDisconnect: info => disconnects.push(info)}))), {code: 'SIWC_SOCKET_INTERRUPTED'})
    assert.equal(http, 0)
    assert.equal(disconnects.length, 1)
    assert.equal(disconnects[0].lastEventType, 'response.output_text.delta')
    assert.equal(disconnects[0].lastEventSequence, 1)
  } finally { active.dispose(); await server.close() }
})

test('abort and disposal release active requests without HTTP fallback', async () => {
  let accepted!: () => void
  let wait = new Promise<void>(resolve => { accepted = resolve })
  const server = await fixture(() => accepted())
  const wire = transport(server)
  try {
    const cancel = new AbortController()
    const pending = collect(wire.stream(request({signal: cancel.signal})))
    await wait
    cancel.abort(new DOMException('Fixture cancellation', 'AbortError'))
    await assert.rejects(pending, {name: 'AbortError'})
    wait = new Promise<void>(resolve => { accepted = resolve })
    const reconnect: TransportDecision[] = []
    const next = collect(wire.stream(request({onDecision: decision => reconnect.push(decision)})))
    await wait
    assert.equal(reconnect[0].connection?.cause, 'cancelled')
    wire.dispose()
    await assert.rejects(next, {name: 'AbortError'})
  } finally { wire.dispose(); await server.close() }
})

test('idle capacity and expiry remove sockets and force a fresh full request', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  const wire = transport(server, {maxIdle: 1, idleMs: 30})
  try {
    await collect(wire.stream(request()))
    await collect(wire.stream(request({sessionId: 'session-two'})))
    await collect(wire.stream(request()))
    assert.equal(server.connections(), 3)
    await new Promise(resolve => setTimeout(resolve, 45))
    await collect(wire.stream(request()))
    assert.equal(server.connections(), 4)
    assert.equal('previous_response_id' in server.messages.at(-1)!, false)
  } finally { wire.dispose(); await server.close() }
})

test('idle socket errors close the cached connection and the next request reconnects', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  const wire = transport(server)
  try {
    await collect(wire.stream(request()))
    const idle = server.clients[0]
    assert.ok(idle.listenerCount('error') > 0)
    assert.doesNotThrow(() => idle.emit('error', new Error('Fixture idle disconnect')))
    await once(idle, 'close')
    const reconnect: TransportDecision[] = []
    await collect(wire.stream(request({onDecision: decision => reconnect.push(decision)})))
    assert.equal(reconnect[0].connection?.cause, 'socket-error')
    assert.equal(reconnect[0].connection?.closeCode, 1006)
    assert.equal(server.connections(), 2)
    assert.equal('previous_response_id' in server.messages[1], false)
  } finally { wire.dispose(); await server.close() }
})

test('malformed and oversized frames terminate before a queued completed event', async () => {
  for (const payload of ['{malformed', JSON.stringify({type: 'response.output_text.delta', delta: 'x'.repeat(17 * 1024 * 1024)})]) {
    let http = 0
    const server = await fixture(socket => {
      socket.send(payload)
      socket.send(JSON.stringify(completed()))
    })
    const wire = transport(server, {http: async () => { http++; return sse(completed()) }})
    const seen: WireEvent[] = []
    try {
      await assert.rejects(async () => {
        for await (const event of wire.stream(request())) seen.push(event)
      }, {code: 'SIWC_INVALID_STREAM'})
      assert.equal(seen.some(event => event.type === 'response.completed'), false)
      assert.equal(http, 0)
    } finally { wire.dispose(); await server.close() }
  }
})

test('a graceful network close permits an already queued completed event', async () => {
  const server = await fixture(socket => {
    socket.send(JSON.stringify(completed()))
    socket.close()
  })
  const wire = transport(server)
  try { assert.equal((await collect(wire.stream(request()))).at(-1)?.type, 'response.completed') }
  finally { wire.dispose(); await server.close() }
})


test('prefix diagnostics identify the first changed or missing item without exposing content', async () => {
  for (const history of [[{role: 'user', content: 'edited'}, ...output], [...input]]) {
    const server = await fixture(socket => socket.send(JSON.stringify(completed())))
    const wire = transport(server)
    const decisions: TransportDecision[] = []
    try {
      await collect(wire.stream(request()))
      await collect(wire.stream(request({body: body(history), confirmedResponseIds: new Set(['resp-one']),
        onDecision: decision => decisions.push(decision)})))
      assert.deepEqual(decisions.map(({connection: _connection, ...decision}) => decision), [{mode: 'ws-full', reason: 'prefix-changed', firstDifference: history.length === 1 ? 1 : 0}])
      assert.equal('previous_response_id' in server.messages[1], false)
    } finally { wire.dispose(); await server.close() }
  }
})

test('an observer failure does not alter socket delivery, continuation or HTTP fallback', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  const wire = transport(server)
  const onDecision = () => { throw new Error('synthetic observer failure') }
  try {
    await collect(wire.stream(request({onDecision})))
    await collect(wire.stream(request({body: body([...input, ...output]), confirmedResponseIds: new Set(['resp-one']), onDecision})))
    assert.equal(server.messages[1].previous_response_id, 'resp-one')
  } finally { wire.dispose(); await server.close() }
  const fallback = new ResponsesTransport({socketFactory: async () => { throw new SocketInterrupted() },
    http: async () => sse(completed())})
  try {
    assert.equal((await collect(fallback.stream(request({onDecision})))).at(-1)?.type, 'response.completed')
  } finally { fallback.dispose() }
})


test('default pool retains confirmed continuation across a long idle period', async (t) => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  const wire = transport(server)
  try {
    await collect(wire.stream(request()))
    const future = Date.now() + 20 * 60_000
    const futureMono = performance.now() + 20 * 60_000
    t.mock.method(Date, 'now', () => future)
    t.mock.method(performance, 'now', () => futureMono)
    const decisions: TransportDecision[] = []
    await collect(wire.stream(request({body: body([...input, ...output, {role: 'user', content: 'later'}]),
      confirmedResponseIds: new Set(['resp-one']), onDecision: decision => decisions.push(decision)})))
    assert.equal(server.connections(), 1)
    assert.deepEqual(decisions.map(({connection: _connection, ...decision}) => decision), [{mode: 'ws-incremental', reason: 'continued'}])
    assert.equal(server.messages[1].previous_response_id, 'resp-one')
  } finally { t.mock.restoreAll(); wire.dispose(); await server.close() }
})

test('rotates socket at 50-minute planned rotation threshold and drains active stream crossing threshold', async (t) => {
  let now = Date.now()
  let mono = performance.now()
  t.mock.method(Date, 'now', () => now)
  t.mock.method(performance, 'now', () => mono)
  const server = await fixture((socket, message) => {
    if ((message.input as {content?: string}[])?.[0]?.content === 'cross-threshold') {
      now += 51 * 60_000
      mono += 51 * 60_000
    }
    socket.send(JSON.stringify(completed()))
  })
  const wire = transport(server)
  try {
    // 1. Idle socket reaching >= 50m rotates with planned-rotation and sends full request on a new connection
    await collect(wire.stream(request()))
    now += 50 * 60_000
    mono += 50 * 60_000
    const rotatedDecisions: TransportDecision[] = []
    await collect(wire.stream(request({
      body: body([...input, ...output, {role: 'user', content: 'after-50m'}]),
      confirmedResponseIds: new Set(['resp-one']),
      onDecision: decision => rotatedDecisions.push(decision),
    })))
    assert.equal(server.connections(), 2)
    assert.equal(rotatedDecisions[0].mode, 'ws-full')
    assert.equal(rotatedDecisions[0].connection?.cause, 'planned-rotation')
    assert.equal('previous_response_id' in server.messages[1], false)

    // 2. Active stream crossing 50m completes response (draining) and rotates on the following turn
    await collect(wire.stream(request({
      sessionId: 'session-drain',
      body: body([{role: 'user', content: 'cross-threshold'}]),
    })))
    assert.equal(server.connections(), 3)
    const afterDrainDecisions: TransportDecision[] = []
    await collect(wire.stream(request({
      sessionId: 'session-drain',
      body: body([{role: 'user', content: 'cross-threshold'}, ...output, {role: 'user', content: 'next-turn'}]),
      confirmedResponseIds: new Set(['resp-one']),
      onDecision: decision => afterDrainDecisions.push(decision),
    })))
    assert.equal(server.connections(), 4)
    assert.equal(afterDrainDecisions[0].mode, 'ws-full')
    assert.equal(afterDrainDecisions[0].connection?.cause, 'planned-rotation')
  } finally { t.mock.restoreAll(); wire.dispose(); await server.close() }
})

test('token generation race in transport keeps newer idle socket and retires late older generation', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  const wire = transport(server)
  try {
    await collect(wire.stream(request({accessToken: 'token-gen-8', credentialGeneration: 8})))
    assert.equal(server.connections(), 1)

    // Late request from generation 7 runs and retires on release without evicting generation 8
    await collect(wire.stream(request({accessToken: 'token-gen-7', credentialGeneration: 7})))
    assert.equal(server.connections(), 2)

    const decisions: TransportDecision[] = []
    await collect(wire.stream(request({
      accessToken: 'token-gen-8',
      credentialGeneration: 8,
      body: body([...input, ...output, {role: 'user', content: 'continue-gen-8'}]),
      confirmedResponseIds: new Set(['resp-one']),
      onDecision: decision => decisions.push(decision),
    })))
    assert.equal(server.connections(), 2)
    assert.equal(decisions[0].mode, 'ws-incremental')
    assert.equal(decisions[0].connection?.state, 'reused')
  } finally { wire.dispose(); await server.close() }
})

test('pre-borrow ping/pong probe failure reconnects on the same request without consuming send budget', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  const wire = transport(server, {pongTimeoutMs: 25, probeIdleMs: 10})
  try {
    await collect(wire.stream(request()))
    assert.equal(server.connections(), 1)
    // Simulate a blackholed socket that ignores ping frames (suppress pong)
    server.clients[0].ping = (() => {}) as typeof WebSocket.prototype.ping
    wire.notifyNetworkChange()

    const budget = createAttemptBudget()
    const decisions: TransportDecision[] = []
    const events = await collect(wire.stream(request({
      budget,
      body: body([...input, ...output, {role: 'user', content: 'after-probe-fail'}]),
      confirmedResponseIds: new Set(['resp-one']),
      onDecision: decision => decisions.push(decision),
    })))
    assert.equal(events.at(-1)?.type, 'response.completed')
    assert.equal(server.connections(), 2)
    assert.equal(decisions.length, 1)
    assert.equal(decisions[0].mode, 'ws-full')
    assert.equal(decisions[0].connection?.cause, 'health-check-failed')
    assert.equal(budget.sendsUsed, 1)
    assert.equal(budget.handshakesUsed, 1)
  } finally { wire.dispose(); await server.close() }
})

test('websocket cooldown bypasses repeated failed handshakes and allows a single recovery prober on expiry or network change', async (t) => {
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  let handshakeAttempts = 0
  let failHandshake = true
  let releaseProbe!: () => void
  const probeGate = new Promise<void>(resolve => { releaseProbe = resolve })
  let blockProbe = false
  const server = await fixture(socket => socket.send(JSON.stringify(completed('resp-ws'))))
  let httpCalls = 0
  const wire = new ResponsesTransport({
    cooldownBaseMs: 30_000,
    cooldownMaxMs: 300_000,
    socketFactory: async (headers, signal) => {
      handshakeAttempts++
      if (blockProbe) await probeGate
      if (failHandshake) throw new SocketInterrupted({cause: 'handshake-failed'})
      return server.socketFactory(headers, signal)
    },
    http: async () => {
      httpCalls++
      return sse(completed(`resp-http-${httpCalls}`))
    },
  })
  try {
    // 1. Initial WS handshake fails -> falls back to HTTP and enters 30s cooldown
    const firstDecisions: TransportDecision[] = []
    await collect(wire.stream(request({onDecision: d => firstDecisions.push(d)})))
    assert.equal(handshakeAttempts, 1)
    assert.equal(httpCalls, 1)
    assert.equal(firstDecisions[0].reason, 'socket-fallback')

    // 2. Request during cooldown window bypasses WS handshake directly to HTTP with reason ws-cooldown
    now += 5_000
    const secondBudget = createAttemptBudget()
    const secondDecisions: TransportDecision[] = []
    await collect(wire.stream(request({budget: secondBudget, onDecision: d => secondDecisions.push(d)})))
    assert.equal(handshakeAttempts, 1)
    assert.equal(httpCalls, 2)
    assert.equal(secondBudget.handshakesUsed, 0)
    assert.equal(secondBudget.sendsUsed, 1)
    assert.equal(secondDecisions[0].mode, 'http-fallback')
    assert.equal(secondDecisions[0].reason, 'ws-cooldown')

    // 3. When cooldown expires (or notifyNetworkChange), only one concurrent request probes WS while another uses HTTP
    wire.notifyNetworkChange()
    failHandshake = false
    blockProbe = true
    const probeDecisions: TransportDecision[] = []
    const concurrentDecisions: TransportDecision[] = []
    const proberPromise = collect(wire.stream(request({sessionId: 's-prober', onDecision: d => probeDecisions.push(d)})))
    await new Promise(resolve => setTimeout(resolve, 10))
    const concurrentPromise = collect(wire.stream(request({sessionId: 's-concurrent', onDecision: d => concurrentDecisions.push(d)})))
    await concurrentPromise
    assert.equal(handshakeAttempts, 2)
    assert.equal(httpCalls, 3)
    assert.equal(concurrentDecisions[0].reason, 'ws-cooldown')

    blockProbe = false
    releaseProbe()
    const proberEvents = await proberPromise
    assert.equal((proberEvents.at(-1)?.response as {id?: string})?.id, 'resp-ws')
    assert.equal(probeDecisions[0].mode, 'ws-full')
  } finally { t.mock.restoreAll(); wire.dispose(); await server.close() }
})

test('recovery probe holds ownership until the first server event', async (t) => {
  let now = 20_000
  t.mock.method(Date, 'now', () => now)
  let handshakeAttempts = 0
  let failHandshake = true
  let httpCalls = 0
  let receiveProbe!: (socket: WebSocket) => void
  const probeReceived = new Promise<WebSocket>(resolve => { receiveProbe = resolve })
  let receiveFirstEvent!: () => void
  const firstEventReceived = new Promise<void>(resolve => { receiveFirstEvent = resolve })
  const server = await fixture((socket, message) => {
    if ((message.input as {content?: string}[])?.[0]?.content === 'await-first-event') {
      receiveProbe(socket)
      return
    }
    socket.send(JSON.stringify(completed('resp-ready')))
  })
  const wire = new ResponsesTransport({
    socketFactory: async (headers, signal) => {
      handshakeAttempts++
      if (failHandshake) throw new SocketInterrupted({cause: 'handshake-failed'})
      return server.socketFactory(headers, signal)
    },
    http: async () => { httpCalls++; return sse(completed('resp-http')) },
  })
  let probeRequest: Promise<WireEvent[]> | undefined
  try {
    await collect(wire.stream(request()))
    failHandshake = false
    now += 30_001
    probeRequest = collect(wire.stream(request({
      sessionId: 'recovery-probe',
      body: body([{role: 'user', content: 'await-first-event'}]),
      onTiming: stage => { if (stage === 'first-event') receiveFirstEvent() },
    })))
    const socket = await probeReceived
    const concurrentBudget = createAttemptBudget()
    const concurrentDecisions: TransportDecision[] = []
    await collect(wire.stream(request({
      sessionId: 'during-probe',
      budget: concurrentBudget,
      onDecision: decision => concurrentDecisions.push(decision),
    })))
    assert.equal(handshakeAttempts, 2)
    assert.equal(server.connections(), 1)
    assert.equal(httpCalls, 2)
    assert.equal(concurrentBudget.handshakesUsed, 0)
    assert.equal(concurrentDecisions[0].reason, 'ws-cooldown')

    socket.send(JSON.stringify({type: 'response.created', response: {id: 'resp-probe', status: 'in_progress'}}))
    await firstEventReceived
    await collect(wire.stream(request({sessionId: 'after-probe-event'})))
    assert.equal(handshakeAttempts, 3)
    assert.equal(server.connections(), 2)
    assert.equal(httpCalls, 2)
    socket.send(JSON.stringify(completed('resp-probe')))
    assert.equal((await probeRequest).at(-1)?.type, 'response.completed')
  } finally {
    wire.dispose()
    await probeRequest?.catch(() => {})
    await server.close()
    t.mock.restoreAll()
  }
})

test('comparison_response_id change in prompt_cache_options preserves ws-incremental continuation', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  const wire = transport(server)
  const decisions: TransportDecision[] = []
  try {
    await collect(wire.stream(request({
      body: {...body(input), prompt_cache_options: {mode: 'implicit', ttl: '30m'}},
      onDecision: d => decisions.push(d),
    })))
    const extra = {role: 'user', content: 'next turn'}
    await collect(wire.stream(request({
      body: {
        ...body([...input, ...output, extra]),
        prompt_cache_options: {mode: 'implicit', ttl: '30m', comparison_response_id: 'resp-one'},
      },
      confirmedResponseIds: new Set(['resp-one']),
      onDecision: d => decisions.push(d),
    })))
    assert.deepEqual(decisions.map(({connection: _connection, ...decision}) => decision), [
      {mode: 'ws-full', reason: 'cold-connection'},
      {mode: 'ws-incremental', reason: 'continued'},
    ])
    assert.equal(server.messages[1].previous_response_id, 'resp-one')
    assert.deepEqual(server.messages[1].input, [extra])
    assert.deepEqual(server.messages[1].prompt_cache_options, {
      mode: 'implicit',
      ttl: '30m',
      comparison_response_id: 'resp-one',
    })
  } finally { wire.dispose(); await server.close() }
})

test('late handshake completing after wire.invalidate closes the new socket immediately without HTTP fallback', async () => {
  let releaseHandshake!: () => void
  const handshakeGate = new Promise<void>(resolve => { releaseHandshake = resolve })
  const server = await fixture(socket => socket.send(JSON.stringify(completed())))
  let httpCalls = 0
  let createdSocket: WebSocket | undefined
  const wire = new ResponsesTransport({
    socketFactory: async (headers, signal) => {
      const sock = await server.socketFactory(headers, signal)
      createdSocket = sock
      await handshakeGate
      return sock
    },
    http: async () => { httpCalls++; return sse(completed()) },
  })
  try {
    const streamPromise = collect(wire.stream(request()))
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.equal(createdSocket?.readyState, WebSocket.OPEN)
    wire.invalidate('connection-one')
    releaseHandshake()
    await assert.rejects(streamPromise, {code: 'SIWC_SOCKET_INTERRUPTED'})
    assert.equal(httpCalls, 0)
    assert.notEqual(createdSocket?.readyState, WebSocket.OPEN)
  } finally { wire.dispose(); await server.close() }
})

test('shared AttemptBudget caps WS send failure + HTTP fallback + HTTP 401 token_expired at maxSends: 2', async () => {
  const server = await fixture(socket => socket.terminate())
  let fetchCalls = 0
  let renewCalls = 0
  const expiredResponse = () => new Response(JSON.stringify({error: {code: 'token_expired'}}), {
    status: 401,
    headers: {'content-type': 'application/json'},
  })
  const wire = transport(server, {
    http: (payload, headers, signal, connectionId, budget) =>
      authenticatedFetch(
        async () => {
          fetchCalls++
          return fetchCalls === 1 ? expiredResponse() : sse(completed('resp-after-refresh'))
        },
        async () => {
          renewCalls++
          return {id: connectionId, accessToken: 'refreshed-token', accountId: 'acc-1'}
        },
        connectionId,
        'https://chatgpt.com/backend-api/codex/responses',
        {method: 'POST', headers, body: JSON.stringify(payload), signal},
        budget,
      ),
  })
  try {
    const wsFallbackBudget = createAttemptBudget()
    await assert.rejects(collect(wire.stream(request({budget: wsFallbackBudget}))), {code: 'AUTH'})
    assert.equal(wsFallbackBudget.sendsUsed, 2)
    assert.equal(wsFallbackBudget.tokenRefreshesUsed, 0)
    assert.equal(fetchCalls, 1)
    assert.equal(renewCalls, 0)

    fetchCalls = 0
    renewCalls = 0
    const directBudget = createAttemptBudget({sendsUsed: 1, attempt: 1})
    const directRes = await authenticatedFetch(
      async () => {
        fetchCalls++
        return fetchCalls === 1 ? expiredResponse() : sse(completed('resp-direct-refreshed'))
      },
      async () => {
        renewCalls++
        return {id: 'connection-one', accessToken: 'refreshed-token', accountId: 'acc-1'}
      },
      'connection-one',
      'https://chatgpt.com/backend-api/codex/responses',
      {method: 'POST', headers: {authorization: 'Bearer old-token'}},
      directBudget,
    )
    assert.equal(directRes.status, 200)
    assert.equal(fetchCalls, 2)
    assert.equal(renewCalls, 1)
    assert.equal(directBudget.tokenRefreshesUsed, 1)
    assert.equal(directBudget.sendsUsed, 2)
    assert.equal(directBudget.attempt, 2)
  } finally { wire.dispose(); await server.close() }
})

test('websocket_connection_limit_reached retires socket and recovers via HTTP before output but does not replay after output', async () => {
  let turn = 0
  const server = await fixture(socket => {
    turn++
    if (turn === 1) {
      socket.send(JSON.stringify({type: 'error', sequence_number: 1, error: {code: 'websocket_connection_limit_reached'}}))
    } else if (turn === 2) {
      socket.send(JSON.stringify({type: 'response.output_text.delta', sequence_number: 1, delta: 'partial'}))
      socket.send(JSON.stringify({type: 'error', sequence_number: 2, error: {code: 'websocket_connection_limit_reached'}}))
    } else {
      socket.send(JSON.stringify(completed('resp-ws-3')))
    }
  })
  let httpCalls = 0
  const wire = transport(server, {
    http: async () => {
      httpCalls++
      return sse(completed(`resp-http-${httpCalls}`))
    },
  })
  try {
    const firstDecisions: TransportDecision[] = []
    const firstDisconnects: DisconnectDiagnostic[] = []
    const firstEvents = await collect(wire.stream(request({
      onDecision: d => firstDecisions.push(d),
      onDisconnect: d => firstDisconnects.push(d),
    })))
    assert.equal(httpCalls, 1)
    assert.equal((firstEvents.at(-1)?.response as {id?: string})?.id, 'resp-http-1')
    assert.deepEqual(firstDisconnects, [{cause: 'connection-limit', lastEventType: 'error', lastEventSequence: 1}])
    assert.deepEqual(firstDecisions.map(({connection: _c, ...d}) => d), [
      {mode: 'ws-full', reason: 'cold-connection'},
      {mode: 'http-fallback', reason: 'connection-limit'},
    ])

    const secondDecisions: TransportDecision[] = []
    const secondDisconnects: DisconnectDiagnostic[] = []
    const secondEvents = await collect(wire.stream(request({
      onDecision: d => secondDecisions.push(d),
      onDisconnect: d => secondDisconnects.push(d),
    })))
    assert.equal(httpCalls, 1)
    assert.equal(server.connections(), 2)
    assert.equal(secondDecisions[0].connection?.cause, 'connection-limit')
    assert.deepEqual(secondDisconnects, [{cause: 'connection-limit', lastEventType: 'error', lastEventSequence: 2}])
    assert.equal(secondEvents.at(-1)?.type, 'error')
  } finally { wire.dispose(); await server.close() }
})

test('handshake succeeding followed by immediate close before any server event increments failure count and enters ws-cooldown', async (t) => {
  let now = 20_000
  t.mock.method(Date, 'now', () => now)
  const server = await fixture(socket => socket.close(1011))
  let httpCalls = 0
  const wire = transport(server, {
    cooldownBaseMs: 30_000,
    cooldownMaxMs: 300_000,
    http: async () => {
      httpCalls++
      return sse(completed(`resp-http-${httpCalls}`))
    },
  })
  try {
    const firstDecisions: TransportDecision[] = []
    await collect(wire.stream(request({onDecision: d => firstDecisions.push(d)})))
    assert.equal(server.connections(), 1)
    assert.equal(httpCalls, 1)
    assert.equal(firstDecisions.at(-1)?.reason, 'socket-fallback')

    now += 5_000
    const secondDecisions: TransportDecision[] = []
    const secondBudget = createAttemptBudget()
    await collect(wire.stream(request({budget: secondBudget, onDecision: d => secondDecisions.push(d)})))
    assert.equal(server.connections(), 1)
    assert.equal(httpCalls, 2)
    assert.equal(secondBudget.handshakesUsed, 0)
    assert.equal(secondDecisions[0].mode, 'http-fallback')
    assert.equal(secondDecisions[0].reason, 'ws-cooldown')
  } finally { t.mock.restoreAll(); wire.dispose(); await server.close() }
})

test('socketEvents tracks queued bytes without re-stringifying received events', async (t) => {
  const rawEvents: WireEvent[] = Array.from({length: 50}, (_, i) => ({
    type: 'response.output_text.delta',
    sequence_number: i + 1,
    output_index: 0,
    content_index: 0,
    delta: `chunk-${i}`,
  }))
  rawEvents.push(completed('resp-count-1'))
  const preEncoded = rawEvents.map(event => Buffer.from(JSON.stringify(event)))
  const server = new WebSocketServer({port: 0, host: '127.0.0.1'})
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Local server did not start')
  server.on('connection', socket => {
    socket.on('message', () => {
      for (const frame of preEncoded) socket.send(frame)
    })
  })
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`)
  await once(client, 'open')
  const spy = t.mock.method(JSON, 'stringify')
  try {
    const received = await collect(socketEvents(client, body(), undefined, 30_000))
    assert.equal(received.length, rawEvents.length)
    assert.deepEqual(received, rawEvents)
    // Only the outbound response.create payload should be serialized.
    assert.equal(spy.mock.callCount(), 1)
  } finally {
    t.mock.restoreAll()
    client.terminate()
    for (const s of server.clients) s.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('self-returning toJSON and key-dependent toJSON preserve standard JSON semantics and terminal completion', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed('resp-tojson'))))
  const wire = transport(server)
  const decisions: TransportDecision[] = []
  try {
    const selfReturning = {
      label: 'safe',
      toJSON() { return this },
    }
    const keyDependent = {
      toJSON(key: string) { return `key:${key}` },
    }
    const firstBody = {
      ...body(input),
      tools: [{
        type: 'namespace',
        name: 'dsh',
        tools: [{ type: 'function', name: 'f', parameters: { self: selfReturning, named: keyDependent } }],
      }],
    }
    const firstEvents = await collect(wire.stream(request({ body: firstBody, onDecision: d => decisions.push(d) })))
    assert.equal(firstEvents.at(-1)?.type, 'response.completed')
    assert.deepEqual((server.messages[0].tools as { tools: { parameters: Record<string, unknown> }[] }[])[0].tools[0].parameters, {
      self: { label: 'safe' },
      named: 'key:named',
    })

    const extra = { role: 'user', content: [{ type: 'input_text', text: { toJSON(key: string) { return `text-for-${key}` } } }] }
    const directIndexed = { toJSON(key: string) { return { role: 'user', content: `direct-idx-${key}` } } }
    const secondBody = {
      ...firstBody,
      input: [...input, ...output, extra, directIndexed],
    }
    const secondEvents = await collect(wire.stream(request({
      body: secondBody,
      confirmedResponseIds: new Set(['resp-tojson']),
      onDecision: d => decisions.push(d),
      onRequestBody: observed => { (observed.input as unknown[]).push({ mutated: true }) },
    })))
    assert.equal(secondEvents.at(-1)?.type, 'response.completed')
    assert.equal(decisions[1].mode, 'ws-incremental')
    assert.deepEqual(server.messages[1].input, [
      { role: 'user', content: [{ type: 'input_text', text: 'text-for-text' }] },
      { role: 'user', content: 'direct-idx-3' },
    ])
  } finally { wire.dispose(); await server.close() }
})

test('throwing headers callback after warming does not leak active sessions and preserves warmed socket reuse', async () => {
  const server = await fixture(socket => socket.send(JSON.stringify(completed('resp-hdr'))))
  let failHeaders = false
  const wire = transport(server, {
    headers: () => {
      if (failHeaders) throw new Error('Invalid runtime header')
      return {'x-fixture-attribution': 'ok'}
    },
  })
  const decisions: TransportDecision[] = []
  try {
    await collect(wire.stream(request({onDecision: d => decisions.push(d)})))
    assert.equal(server.connections(), 1)

    failHeaders = true
    for (let i = 0; i < 4; i++) {
      await assert.rejects(collect(wire.stream(request())), /Invalid runtime header/)
    }

    failHeaders = false
    const extra = {role: 'user', content: 'recovered'}
    await collect(wire.stream(request({
      body: body([...input, ...output, extra]),
      confirmedResponseIds: new Set(['resp-hdr']),
      onDecision: d => decisions.push(d),
    })))
    assert.equal(server.connections(), 1)
    assert.equal(decisions[1].mode, 'ws-incremental')
    assert.equal(decisions[1].connection?.state, 'reused')
    assert.equal(server.messages[1].previous_response_id, 'resp-hdr')
  } finally { wire.dispose(); await server.close() }
})

test('post-send mutation of request input does not corrupt baseline or cause invalid incremental continuation', async () => {
  let holdCompletion!: () => void
  let receivedFirst!: () => void
  const firstArrived = new Promise<void>(resolve => { receivedFirst = resolve })
  const allowComplete = new Promise<void>(resolve => { holdCompletion = resolve })
  let turn = 0
  const server = await fixture(socket => {
    turn++
    if (turn === 1) {
      socket.send(JSON.stringify({ type: 'response.created', response: { id: 'resp-mut', status: 'in_progress' } }))
      receivedFirst()
      void allowComplete.then(() => socket.send(JSON.stringify(completed('resp-mut'))))
    } else {
      socket.send(JSON.stringify(completed('resp-mut-2')))
    }
  })
  const wire = transport(server)
  const decisions: TransportDecision[] = []
  try {
    const mutableItem = { role: 'user', content: 'original' }
    const firstTurn = collect(wire.stream(request({ body: body([mutableItem]), onDecision: d => decisions.push(d) })))
    await firstArrived
    mutableItem.content = 'mutated-after-send'
    holdCompletion()
    const firstEvents = await firstTurn
    assert.equal(firstEvents.at(-1)?.type, 'response.completed')
    assert.deepEqual(server.messages[0].input, [{ role: 'user', content: 'original' }])

    const secondEvents = await collect(wire.stream(request({
      body: body([mutableItem, ...output, { role: 'user', content: 'next' }]),
      confirmedResponseIds: new Set(['resp-mut']),
      onDecision: d => decisions.push(d),
    })))
    assert.equal(secondEvents.at(-1)?.type, 'response.completed')
    assert.equal(decisions[1].mode, 'ws-full')
    assert.equal(decisions[1].reason, 'prefix-changed')
    assert.equal(decisions[1].firstDifference, 0)
    assert.equal('previous_response_id' in server.messages[1], false)
  } finally { holdCompletion(); wire.dispose(); await server.close() }
})

test('stateful toJSON is called once per value across WS send, retry, HTTP fallback, cooldown, and observers', async (t) => {
  // 1. WS send + observer + subsequent continuation must agree on 1st-call value
  {
    const server = await fixture(socket => socket.send(JSON.stringify(completed('resp-stateful-1'))))
    const wire = transport(server)
    const decisions: TransportDecision[] = []
    const observed: Record<string, unknown>[] = []
    try {
      let contentCalls = 0
      let toolCalls = 0
      let cacheCalls = 0
      const statefulContent = { toJSON(key: string) { contentCalls++; return contentCalls === 1 ? `${key}:string` : 123 } }
      const statefulParam = { toJSON(key: string) { toolCalls++; return toolCalls === 1 ? `${key}:v1` : 999 } }
      const statefulMode = { toJSON() { cacheCalls++; return cacheCalls === 1 ? 'implicit' : 'mutated' } }
      const firstBody = {
        ...body([{ role: 'user', content: statefulContent }]),
        tools: [{ type: 'function', name: 'f', parameters: { field: statefulParam } }],
        prompt_cache_options: { mode: statefulMode, comparison_response_id: 'cmp-1' },
      }
      await collect(wire.stream(request({
        body: firstBody,
        onDecision: d => decisions.push(d),
        onRequestBody: payload => {
          observed.push(structuredClone(payload))
          ;(payload.input as Record<string, unknown>[])[0].content = 'observer-mutated'
        },
      })))
      assert.equal(contentCalls, 1)
      assert.equal(toolCalls, 1)
      assert.equal(cacheCalls, 1)
      assert.deepEqual(server.messages[0].input, [{ role: 'user', content: 'content:string' }])
      assert.deepEqual((server.messages[0].tools as { parameters: Record<string, unknown> }[])[0].parameters, { field: 'field:v1' })
      assert.deepEqual(server.messages[0].prompt_cache_options, { mode: 'implicit', comparison_response_id: 'cmp-1' })
      assert.deepEqual(observed[0].input, [{ role: 'user', content: 'content:string' }])

      // Matching the 1st-call wire value continues incrementally
      await collect(wire.stream(request({
        body: {
          ...body([{ role: 'user', content: 'content:string' }, ...output, { role: 'user', content: 'next' }]),
          tools: [{ type: 'function', name: 'f', parameters: { field: 'field:v1' } }],
          prompt_cache_options: { mode: 'implicit', comparison_response_id: 'cmp-2' },
        },
        confirmedResponseIds: new Set(['resp-stateful-1']),
        onDecision: d => decisions.push(d),
      })))
      assert.equal(decisions[1].mode, 'ws-incremental')
      assert.equal(decisions[1].reason, 'continued')

      // Using the 2nd-call value (123) does not falsely continue
      await collect(wire.stream(request({
        body: {
          ...body([{ role: 'user', content: 123 }, ...output, { role: 'user', content: 'next' }, ...output, { role: 'user', content: 'third' }]),
          tools: [{ type: 'function', name: 'f', parameters: { field: 'field:v1' } }],
          prompt_cache_options: { mode: 'implicit' },
        },
        confirmedResponseIds: new Set(['resp-stateful-1']),
        onDecision: d => decisions.push(d),
      })))
      assert.equal(decisions[2].mode, 'ws-full')
      assert.equal(decisions[2].reason, 'prefix-changed')
      assert.equal(decisions[2].firstDifference, 0)
    } finally { wire.dispose(); await server.close() }
  }

  // 2. Single snapshot reused across WS incremental -> previous_response_not_found full retry -> HTTP fallback + observers
  {
    let turn = 0
    const server = await fixture((socket, message) => {
      turn++
      if (turn === 1) {
        socket.send(JSON.stringify(completed('resp-chain-1')))
      } else if (message.previous_response_id) {
        socket.send(JSON.stringify({ type: 'error', error: { code: 'previous_response_not_found' } }))
      } else {
        socket.terminate()
      }
    })
    const httpBodies: Record<string, unknown>[] = []
    const httpSerialized: string[] = []
    const wire = transport(server, {
      http: async payload => {
        httpBodies.push(structuredClone(payload))
        httpSerialized.push(JSON.stringify(payload))
        return sse(completed('resp-chain-http'))
      },
    })
    const decisions: TransportDecision[] = []
    const observed: Record<string, unknown>[] = []
    try {
      await collect(wire.stream(request({
        body: {
          ...body([{ role: 'user', content: 'hi' }]),
          tools: [{ type: 'function', name: 't', parameters: { x: 'a' } }],
        },
      })))
      let prefixCalls = 0
      let deltaCalls = 0
      let toolCalls = 0
      const chainBody = {
        ...body([
          { role: 'user', content: { toJSON() { prefixCalls++; return prefixCalls === 1 ? 'hi' : 'wrong-prefix' } } },
          ...output,
          { role: 'user', content: { toJSON() { deltaCalls++; return deltaCalls === 1 ? 'string' : 123 } } },
        ]),
        tools: [{ type: 'function', name: 't', parameters: { x: { toJSON() { toolCalls++; return toolCalls === 1 ? 'a' : 'b' } } } }],
      }
      const events = await collect(wire.stream(request({
        body: chainBody,
        confirmedResponseIds: new Set(['resp-chain-1']),
        budget: createAttemptBudget({ maxSends: 3 }),
        onDecision: d => decisions.push(d),
        onRequestBody: payload => {
          observed.push(structuredClone(payload))
          ;(payload.input as Record<string, unknown>[]).push({ injectedByObserver: true })
        },
      })))
      assert.equal(events.at(-1)?.type, 'response.completed')
      assert.equal(prefixCalls, 1)
      assert.equal(deltaCalls, 1)
      assert.equal(toolCalls, 1)
      assert.deepEqual(decisions.map(({ connection: _c, ...d }) => d), [
        { mode: 'ws-incremental', reason: 'continued' },
        { mode: 'ws-full', reason: 'previous-response-missing' },
        { mode: 'http-fallback', reason: 'socket-fallback' },
      ])
      // All three attempts (incremental, retry full, HTTP fallback) and all three observer snapshots agree on 1st-call values
      assert.deepEqual(server.messages[1].input, [{ role: 'user', content: 'string' }])
      assert.deepEqual(server.messages[2].input, [{ role: 'user', content: 'hi' }, ...output, { role: 'user', content: 'string' }])
      assert.deepEqual(httpBodies[0].input, [{ role: 'user', content: 'hi' }, ...output, { role: 'user', content: 'string' }])
      assert.deepEqual((JSON.parse(httpSerialized[0]) as { tools: { parameters: Record<string, unknown> }[] }).tools[0].parameters, { x: 'a' })
      assert.deepEqual(observed[0].input, [{ role: 'user', content: 'string' }])
      assert.deepEqual(observed[1].input, [{ role: 'user', content: 'hi' }, ...output, { role: 'user', content: 'string' }])
      assert.deepEqual(observed[2].input, [{ role: 'user', content: 'hi' }, ...output, { role: 'user', content: 'string' }])
    } finally { wire.dispose(); await server.close() }
  }

  // 3. Direct HTTP during ws-cooldown evaluates toJSON once even with onRequestBody + JSON.stringify in options.http
  {
    let now = 50_000
    t.mock.method(Date, 'now', () => now)
    const httpBodies: Record<string, unknown>[] = []
    const wire = new ResponsesTransport({
      cooldownBaseMs: 30_000,
      socketFactory: async () => { throw new SocketInterrupted({ cause: 'handshake-failed' }) },
      http: async payload => {
        httpBodies.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>)
        return sse(completed('resp-cd'))
      },
    })
    try {
      // Enter cooldown via handshake failure
      await collect(wire.stream(request()))
      now += 1_000
      let cooldownCalls = 0
      const observed: Record<string, unknown>[] = []
      const decisions: TransportDecision[] = []
      await collect(wire.stream(request({
        body: body([{ role: 'user', content: { toJSON() { cooldownCalls++; return cooldownCalls === 1 ? 'string' : 123 } } }]),
        onDecision: d => decisions.push(d),
        onRequestBody: payload => {
          observed.push(structuredClone(payload))
          ;(payload.input as Record<string, unknown>[])[0].content = 'observer-changed'
        },
      })))
      assert.equal(decisions[0].reason, 'ws-cooldown')
      assert.equal(cooldownCalls, 1)
      assert.deepEqual(observed[0].input, [{ role: 'user', content: 'string' }])
      assert.deepEqual(httpBodies[1].input, [{ role: 'user', content: 'string' }])
    } finally { t.mock.restoreAll(); wire.dispose() }
  }
})

test('post-send input mutation does not leak into previous_response_not_found retry or HTTP fallback', async () => {
  // 1. previous_response_not_found full retry preserves pre-send snapshot and matches subsequent continuation
  {
    let receivedIncremental!: () => void
    let releaseRetryError!: () => void
    const incrementalArrived = new Promise<void>(resolve => { receivedIncremental = resolve })
    const allowRetryError = new Promise<void>(resolve => { releaseRetryError = resolve })
    let turn = 0
    const server = await fixture((socket, message) => {
      turn++
      if (turn === 1) {
        socket.send(JSON.stringify(completed('resp-r1')))
      } else if (message.previous_response_id === 'resp-r1') {
        receivedIncremental()
        void allowRetryError.then(() => socket.send(JSON.stringify({ type: 'error', error: { code: 'previous_response_not_found' } })))
      } else if (turn === 3) {
        socket.send(JSON.stringify(completed('resp-r2')))
      } else {
        socket.send(JSON.stringify(completed(`resp-r${turn}`)))
      }
    })
    const wire = transport(server)
    const decisions: TransportDecision[] = []
    const observed: Record<string, unknown>[] = []
    try {
      await collect(wire.stream(request()))
      const mutableTail = { role: 'user', content: 'more' }
      const secondTurn = collect(wire.stream(request({
        body: body([...input, ...output, mutableTail]),
        confirmedResponseIds: new Set(['resp-r1']),
        onDecision: d => decisions.push(d),
        onRequestBody: payload => observed.push(structuredClone(payload)),
      })))
      await incrementalArrived
      mutableTail.content = 'changed'
      releaseRetryError()
      const secondEvents = await secondTurn
      assert.equal(secondEvents.at(-1)?.type, 'response.completed')
      assert.deepEqual(decisions.map(({ connection: _c, ...d }) => d), [
        { mode: 'ws-incremental', reason: 'continued' },
        { mode: 'ws-full', reason: 'previous-response-missing' },
      ])
      // Retry sent the pre-send snapshot ('more'), not the post-send mutation ('changed')
      assert.deepEqual(server.messages[1].input, [{ role: 'user', content: 'more' }])
      assert.deepEqual(server.messages[2].input, [...input, ...output, { role: 'user', content: 'more' }])
      assert.deepEqual(observed[1].input, [...input, ...output, { role: 'user', content: 'more' }])

      // Next turn with 'more' (what was actually sent) continues incrementally
      await collect(wire.stream(request({
        body: body([...input, ...output, { role: 'user', content: 'more' }, ...output, { role: 'user', content: 'after' }]),
        confirmedResponseIds: new Set(['resp-r2']),
        onDecision: d => decisions.push(d),
      })))
      assert.equal(decisions[2].mode, 'ws-incremental')
      assert.equal(decisions[2].reason, 'continued')

      // Next turn with 'changed' triggers prefix-changed instead of falsely continuing
      await collect(wire.stream(request({
        body: body([...input, ...output, { role: 'user', content: 'changed' }, ...output, { role: 'user', content: 'after' }, ...output, { role: 'user', content: 'final' }]),
        confirmedResponseIds: new Set(['resp-r4']),
        onDecision: d => decisions.push(d),
      })))
      assert.equal(decisions[3].mode, 'ws-full')
      assert.equal(decisions[3].reason, 'prefix-changed')
      assert.equal(decisions[3].firstDifference, 2)
    } finally { releaseRetryError(); wire.dispose(); await server.close() }
  }

  // 2. HTTP fallback after post-send socket drop sends pre-send snapshot ('more'), not mutated ('changed')
  {
    let receivedWs!: () => void
    let releaseDrop!: () => void
    const wsArrived = new Promise<void>(resolve => { receivedWs = resolve })
    const allowDrop = new Promise<void>(resolve => { releaseDrop = resolve })
    const server = await fixture(socket => {
      receivedWs()
      void allowDrop.then(() => socket.terminate())
    })
    const httpBodies: Record<string, unknown>[] = []
    const observed: Record<string, unknown>[] = []
    const wire = transport(server, {
      http: async payload => {
        httpBodies.push(structuredClone(payload))
        return sse(completed('resp-http-mut'))
      },
    })
    try {
      const mutableItem = { role: 'user', content: 'more' }
      const pending = collect(wire.stream(request({
        body: body([mutableItem]),
        onRequestBody: payload => observed.push(structuredClone(payload)),
      })))
      await wsArrived
      mutableItem.content = 'changed'
      releaseDrop()
      const events = await pending
      assert.equal(events.at(-1)?.type, 'response.completed')
      assert.deepEqual(server.messages[0].input, [{ role: 'user', content: 'more' }])
      assert.deepEqual(httpBodies[0].input, [{ role: 'user', content: 'more' }])
      assert.deepEqual(observed[1].input, [{ role: 'user', content: 'more' }])
    } finally { releaseDrop(); wire.dispose(); await server.close() }
  }
})

test('WS and HTTP share native JSON.stringify parity for function/class static toJSON and original property evaluation order', async (t) => {
  // 1. Class/function with static toJSON (e.g. schema properties.q) matches native JSON.stringify across WS and direct HTTP
  {
    let qCalls = 0
    let qType = 'string'
    class QuerySchema {
      static toJSON(key: string) {
        qCalls++
        return { type: qType, description: `param:${key}` }
      }
    }
    let selfFnCalls = 0
    const selfReturningFn = Object.assign(() => {}, {
      toJSON() { selfFnCalls++; return this },
    })
    const makeToolBody = (items: unknown[]) => ({
      ...body(items),
      tools: [{
        type: 'function',
        name: 'search',
        parameters: {
          type: 'object',
          properties: {
            q: QuerySchema,
            omittedPlain: () => {},
            omittedSelf: selfReturningFn,
          },
          required: ['q'],
          examples: [selfReturningFn, () => {}],
        },
      }],
    })

    const server = await fixture(socket => socket.send(JSON.stringify(completed('resp-fn-1'))))
    const wsWire = transport(server)
    const httpBodies: Record<string, unknown>[] = []
    let now = 80_000
    t.mock.method(Date, 'now', () => now)
    const httpWire = new ResponsesTransport({
      cooldownBaseMs: 30_000,
      socketFactory: async () => { throw new SocketInterrupted({ cause: 'handshake-failed' }) },
      http: async payload => {
        httpBodies.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>)
        return sse(completed('resp-fn-http'))
      },
    })
    const decisions: TransportDecision[] = []
    try {
      // Enter ws-cooldown on httpWire
      await collect(httpWire.stream(request()))
      now += 1_000

      // Send over WS
      qCalls = 0
      selfFnCalls = 0
      await collect(wsWire.stream(request({ body: makeToolBody(input), onDecision: d => decisions.push(d) })))
      assert.equal(qCalls, 1)
      assert.equal(selfFnCalls, 2) // once for properties.omittedSelf, once for examples[0]

      // Send over direct HTTP (ws-cooldown)
      qCalls = 0
      selfFnCalls = 0
      await collect(httpWire.stream(request({ body: makeToolBody(input) })))
      assert.equal(qCalls, 1)
      assert.equal(selfFnCalls, 2)

      // Exact WS vs HTTP parity: properties.q preserved, functions omitted in object / null in array
      assert.deepEqual(server.messages[0].tools, httpBodies[1].tools)
      const wsParams = (server.messages[0].tools as { parameters: Record<string, unknown> }[])[0].parameters
      assert.deepEqual(wsParams, {
        type: 'object',
        properties: { q: { type: 'string', description: 'param:q' } },
        required: ['q'],
        examples: [null, null],
      })

      // Changing static toJSON output from 'string' to 'number' must trigger settings-changed (ws-full), not ws-incremental
      qType = 'number'
      await collect(wsWire.stream(request({
        body: makeToolBody([...input, ...output, { role: 'user', content: 'next' }]),
        confirmedResponseIds: new Set(['resp-fn-1']),
        onDecision: d => decisions.push(d),
      })))
      assert.equal(decisions[1].mode, 'ws-full')
      assert.equal(decisions[1].reason, 'settings-changed')
      assert.deepEqual(
        ((server.messages[1].tools as { parameters: { properties: Record<string, unknown> } }[])[0].parameters.properties.q),
        { type: 'number', description: 'param:q' },
      )
    } finally { t.mock.restoreAll(); wsWire.dispose(); httpWire.dispose(); await server.close() }
  }

  // 2. Shared stateful counter in { z, a } evaluates in original declaration order (z before a) across WS and HTTP,
  //    while still canonicalizing keys afterward for incremental continuation
  {
    const makeOrderedBody = (items: unknown[]) => {
      let counter = 0
      const next = () => ({ toJSON(key: string) { counter++; return `${key}:${counter}` } })
      return {
        model: 'gpt-5.4',
        z_top: next(),
        a_top: next(),
        prompt_cache_options: { ttl: next(), mode: next(), comparison_response_id: next() },
        tools: [{
          type: 'function',
          name: 'ordered',
          parameters: { z: next(), a: next() },
        }],
        input: items.map(item => item === 'COUNTER_ITEM' ? { z: next(), a: next() } : item),
        store: false,
      }
    }

    const server = await fixture(socket => socket.send(JSON.stringify(completed('resp-ord-1'))))
    const wsWire = transport(server)
    const httpBodies: Record<string, unknown>[] = []
    let now = 90_000
    t.mock.method(Date, 'now', () => now)
    const httpWire = new ResponsesTransport({
      cooldownBaseMs: 30_000,
      socketFactory: async () => { throw new SocketInterrupted({ cause: 'handshake-failed' }) },
      http: async payload => {
        httpBodies.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>)
        return sse(completed('resp-ord-http'))
      },
    })
    const decisions: TransportDecision[] = []
    try {
      // Enter ws-cooldown on httpWire
      await collect(httpWire.stream(request()))
      now += 1_000

      await collect(wsWire.stream(request({
        body: makeOrderedBody(['COUNTER_ITEM']),
        onDecision: d => decisions.push(d),
      })))
      await collect(httpWire.stream(request({
        body: makeOrderedBody(['COUNTER_ITEM']),
      })))

      const wsMsg = server.messages[0]
      const httpMsg = httpBodies[1]
      // Strip transport-specific envelope keys and compare exact resolved values
      const { type: _wsType, ...wsBody } = wsMsg
      const { stream: _httpStream, ...httpBody } = httpMsg
      assert.deepEqual(wsBody, httpBody)
      assert.equal(wsBody.z_top, 'z_top:1')
      assert.equal(wsBody.a_top, 'a_top:2')
      assert.deepEqual(wsBody.prompt_cache_options, {
        ttl: 'ttl:3',
        mode: 'mode:4',
        comparison_response_id: 'comparison_response_id:5',
      })
      assert.deepEqual((wsBody.tools as { parameters: Record<string, unknown> }[])[0].parameters, {
        z: 'z:6',
        a: 'a:7',
      })
      assert.deepEqual(wsBody.input, [{ z: 'z:8', a: 'a:9' }])

      // Subsequent turn with keys declared in reversed order (a before z) but identical values continues incrementally
      await collect(wsWire.stream(request({
        body: {
          a_top: 'a_top:2',
          z_top: 'z_top:1',
          model: 'gpt-5.4',
          prompt_cache_options: { mode: 'mode:4', ttl: 'ttl:3', comparison_response_id: 'cmp-different' },
          tools: [{
            name: 'ordered',
            parameters: { a: 'a:7', z: 'z:6' },
            type: 'function',
          }],
          input: [{ a: 'a:9', z: 'z:8' }, ...output, { role: 'user', content: 'follow-up' }],
          store: false,
        },
        confirmedResponseIds: new Set(['resp-ord-1']),
        onDecision: d => decisions.push(d),
      })))
      assert.equal(decisions[1].mode, 'ws-incremental')
      assert.equal(decisions[1].reason, 'continued')
    } finally { t.mock.restoreAll(); wsWire.dispose(); httpWire.dispose(); await server.close() }
  }
})

test('unexpected error while recording baseline clears baseline without dropping terminal usage or finish', async () => {
  const completedWithUsage: WireEvent = {
    type: 'response.completed',
    response: {
      id: 'resp-good',
      status: 'completed',
      output: [{ type: 'message', id: 'msg-good', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
      usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 4 } },
    },
  }
  const createFakeSocket = () => {
    const sock = new EventEmitter()
    return Object.assign(sock, {
      readyState: WebSocket.OPEN as number,
      send(_payload: string, cb?: (err?: Error) => void) {
        cb?.()
        setImmediate(() => {
          sock.emit('message', Buffer.from(JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' })))
          sock.emit('message', Buffer.from(JSON.stringify(completedWithUsage)))
        })
      },
      terminate() { this.readyState = WebSocket.CLOSED },
    }) as unknown as WebSocket
  }
  const wire = new ResponsesTransport({
    socketFactory: async () => createFakeSocket(),
    http: async () => { throw new Error('Unexpected HTTP') },
  })
  const adapter = new ChatGPTSiwcAdapter({
    connection: async () => ({ id: 'connection-one', accessToken: 'fixture-access' }),
    authorize: async () => {},
    socketFactory: async () => createFakeSocket(),
    fetch: async url => {
      if (String(url).endsWith('/models')) {
        return Response.json({ models: [{ slug: 'fixture-model', display_name: 'Fixture', visibility: 'list' }] })
      }
      throw new Error('Unexpected HTTP')
    },
  })
  const origParse = JSON.parse
  JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    const parsed = origParse(text, reviver)
    if (parsed && typeof parsed === 'object' && (parsed as WireEvent).type === 'response.completed') {
      const response = (parsed as { response: { output: Record<string, unknown>[] } }).response
      // Keep message fields readable for stream finalization while making extra property enumeration throw in remember().
      Object.defineProperty(response.output[0], 'boom', { enumerable: true, get() { throw new Error('baseline boom') } })
    }
    return parsed
  }) as typeof JSON.parse
  try {
    const events = await collect(wire.stream(request()))
    assert.equal(events.at(-1)?.type, 'response.completed')
    // Baseline was abandoned cleanly rather than crashing the stream.
    assert.equal(wire.baselineResponseId('connection-one', 'session-one', 'fixture-access'), undefined)

    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'chatgpt-siwc',
      model: 'fixture-model',
      sessionId: 'session-one' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })) {
      chunks.push(chunk)
    }
    assert.deepEqual(chunks.filter(chunk => chunk.type === 'usage'), [
      { type: 'usage', usage: { inputTokens: 6, cacheReadTokens: 4, outputTokens: 2 } },
    ])
    assert.equal(chunks.at(-1)?.type, 'finish')
  } finally {
    JSON.parse = origParse
    wire.dispose()
    adapter.dispose()
  }
})

test('socketEvents drains large bursts via head index, rejects oversized buffers pre-decode, and decodes ArrayBufferView frames', async () => {
  // 1. Large queued burst (>64 events) drains in exact order under consumer backpressure
  const burstEmitter = new EventEmitter()
  const burstCount = 150
  const burstSocket = Object.assign(burstEmitter, {
    readyState: WebSocket.OPEN,
    send(_payload: string, cb?: (err?: Error) => void) {
      cb?.()
      for (let i = 0; i < burstCount; i++) {
        burstEmitter.emit('message', Buffer.from(JSON.stringify({
          type: 'response.output_text.delta', sequence_number: i + 1, delta: `d${i}`,
        })))
      }
      burstEmitter.emit('message', Buffer.from(JSON.stringify(completed('resp-burst'))))
    },
  })
  const burstEvents = await collect(socketEvents(burstSocket as unknown as WebSocket, body(), undefined, 30_000))
  assert.equal(burstEvents.length, burstCount + 1)
  assert.equal(burstEvents[0].delta, 'd0')
  assert.equal(burstEvents[burstCount - 1].delta, `d${burstCount - 1}`)
  assert.equal(burstEvents[burstCount].type, 'response.completed')

  // 2. Oversized Buffer is rejected before decoding to string
  const oversizedEmitter = new EventEmitter()
  let decoded = false
  const oversizedSocket = Object.assign(oversizedEmitter, {
    readyState: WebSocket.OPEN,
    send(_payload: string, cb?: (err?: Error) => void) {
      cb?.()
      const huge = Buffer.alloc(16 * 1024 * 1024 + 1)
      huge.toString = () => { decoded = true; return '' }
      oversizedEmitter.emit('message', huge)
    },
  })
  await assert.rejects(collect(socketEvents(oversizedSocket as unknown as WebSocket, body(), undefined, 30_000)),
    { code: 'SIWC_INVALID_STREAM' })
  assert.equal(decoded, false)

  // 3. ArrayBufferView (DataView and Uint16Array) with non-zero byteOffset decodes accurately
  const viewEmitter = new EventEmitter()
  const viewSocket = Object.assign(viewEmitter, {
    readyState: WebSocket.OPEN,
    send(_payload: string, cb?: (err?: Error) => void) {
      cb?.()
      const prefix = Buffer.from('PADDING!')
      const firstBytes = Buffer.from(JSON.stringify({ type: 'response.output_text.delta', delta: 'from-dataview' }))
      const buf1 = Buffer.concat([prefix, firstBytes, prefix])
      const dataView = new DataView(buf1.buffer, buf1.byteOffset + prefix.byteLength, firstBytes.byteLength)
      viewEmitter.emit('message', dataView)

      // Ensure even byte length for Uint16Array slice with non-zero byteOffset
      let secondJson = JSON.stringify(completed('resp-view'))
      if (Buffer.byteLength(secondJson) % 2 !== 0) secondJson += ' '
      const secondBytes = Buffer.from(secondJson)
      const buf2 = Buffer.concat([prefix, secondBytes, prefix])
      const uint16 = new Uint16Array(buf2.buffer, buf2.byteOffset + prefix.byteLength, secondBytes.byteLength / 2)
      viewEmitter.emit('message', uint16)
    },
  })
  const viewEvents = await collect(socketEvents(viewSocket as unknown as WebSocket, body(), undefined, 30_000))
  assert.equal(viewEvents.length, 2)
  assert.equal(viewEvents[0].delta, 'from-dataview')
  assert.equal(viewEvents[1].type, 'response.completed')
})
