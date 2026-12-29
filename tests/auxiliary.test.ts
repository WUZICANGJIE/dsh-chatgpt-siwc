import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmError, ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { ChatGPTSiwcAdapter, type ProviderDependencies } from '../src/provider/adapter.js'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'session-title': true
    compaction: true
    'timeline-report': true
    'auto-review': true
  }
}

const request: GenerateOptions = {
  provider: 'chatgpt-siwc', model: 'catalog-fixture',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize this' }] }],
}
const title = { purpose: 'session-title', maxTokens: 64 } as const
const compaction = { purpose: 'compaction', maxTokens: 65_536 } as const
const timeline = { purpose: 'timeline-report', maxTokens: 4096 } as const
function completed(text: string) {
  return { type: 'response.completed', response: {
    output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 10, output_tokens: 2 },
  } }
}
function sse(...events: object[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
}
function fixture(t: TestContext, respond = (_init?: RequestInit) => sse(completed('摘要')), extra: Partial<ProviderDependencies> = {}) {
  const bodies: Record<string, unknown>[] = []
  const adapter = new ChatGPTSiwcAdapter({
    connection: async () => ({ id: 'fixture', accessToken: 'synthetic' }),
    authorize: async () => {}, websocket: false,
    fetch: async (url, init) => {
      if (String(url).endsWith('/models')) return Response.json({ models: [
        { slug: request.model, display_name: 'Fixture', visibility: 'list' },
      ] })
      bodies.push(JSON.parse(String(init?.body)))
      return respond(init)
    },
    ...extra,
  })
  t.after(() => adapter.dispose())
  return { adapter, bodies }
}
async function collect(stream: AsyncIterable<StreamChunk>) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function stderr(t: TestContext) {
  const lines: string[] = []
  t.mock.method(process.stderr, 'write', (chunk: string) => { lines.push(String(chunk)); return true })
  return lines
}

test('stream failures log only fixed labels and preserve provider callbacks and thrown errors', async t => {
  const lines = stderr(t)
  const errors: Error[] = []
  const { adapter } = fixture(t, () => sse({ type: 'response.failed', response: {
    error: { code: 'private_provider_code', param: 'private_field', message: 'private body' },
    usage: { input_tokens: 7890, output_tokens: 4321 },
  } }), { onError: error => errors.push(error) })
  const prepared = await adapter.prepareCall(request.provider, request.model)
  await assert.rejects(collect(prepared.stream({ ...request, ...timeline })), error => error === errors[0])
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /private_provider_code/)
  assert.deepEqual(lines, ['[chatgpt-siwc] purpose=timeline-report stage=stream code=SIWC_PROVIDER_ERROR\n'])
})

test('untrusted purpose and error codes cannot reach stderr', async t => {
  const lines = stderr(t)
  const failure = LlmError.fromFailure({ message: 'private message', code: 'SIWC_PRIVATE_IDENTIFIER' })
  const { adapter } = fixture(t, undefined, { authorize: async () => { throw failure } })
  await assert.rejects(collect(adapter.stream({ ...request, purpose: 'private\nvalue' })), error => error === failure)
  assert.deepEqual(lines, ['[chatgpt-siwc] purpose=other stage=prepare code=UNKNOWN\n'])
})

test('transport and DSH cancellation errors are silent without a caller signal', async t => {
  const lines = stderr(t)
  for (const failure of [new DOMException('cancelled', 'AbortError'), new LlmError('cancelled', 'ABORTED')]) {
    const { adapter } = fixture(t, () => { throw failure })
    await assert.rejects(collect(adapter.stream(request)), error => error === failure)
  }
  assert.deepEqual(lines, [])
})

test('a broken warning sink cannot replace the stream failure', async t => {
  const warning = t.mock.method(console, 'warn', () => { throw new Error('sink unavailable') })
  const failure = new Error('private failure')
  const { adapter } = fixture(t, () => { throw failure })
  await assert.rejects(collect(adapter.stream(request)), error => error === failure)
  assert.equal(warning.mock.callCount(), 1)
})

test('a recovered capability retry is silent', async t => {
  const lines = stderr(t)
  const { adapter, bodies } = fixture(t, init => JSON.parse(String(init?.body)).prompt_cache_options
    ? Response.json({ error: { code: 'unsupported_parameter', param: 'prompt_cache_options' } }, { status: 400 })
    : sse(completed('ok')), { enhancements: { cacheOptions: { mode: 'implicit' } } })
  assert.equal((await collect(adapter.stream(request))).at(-1)?.type, 'finish')
  assert.equal(bodies.length, 2)
  assert.deepEqual(lines, [])
})

test('auxiliary requests keep selected effort without requesting an extra reasoning summary', async t => {
  const { adapter, bodies } = fixture(t)
  const reasoningEffort = ReasoningEffortId('low')
  for (const opts of [title, compaction, timeline, {}]) await collect(adapter.stream({...request, ...opts, reasoningEffort}))
  assert.deepEqual(bodies.map(body => body.reasoning), [{effort: 'low'}, {effort: 'low'}, {effort: 'low'}, {effort: 'low', summary: 'auto'}])
})

for (const options of [title, compaction, timeline]) {
  test(`DSH ${options.purpose} accepts maxTokens locally and returns protocol usage`, async t => {
    const { adapter, bodies } = fixture(t)
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    t.after(() => ctx.fiber.dispose())
    ctx.llm.registerAdapter([request.provider], adapter)
    const chunks = await collect(ctx.llm.stream({ ...request, ...options }))
    const last = chunks.at(-1)
    assert.deepEqual(last?.type === 'finish' && last.reason, { kind: 'stop' })
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === '摘要'))
    assert.deepEqual(chunks.filter(chunk => chunk.type === 'usage'), [
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
    ])
    assert.equal(bodies.length, 1)
    assert.equal(bodies[0].model, request.model)
    for (const field of ['maxTokens', 'max_tokens', 'max_output_tokens', 'purpose']) assert.ok(!(field in bodies[0]))
  })
}

test('auxiliary compatibility does not relax other unsupported parameters or ordinary maxTokens', async t => {
  const lines = stderr(t)
  const { adapter, bodies } = fixture(t)
  for (const options of [
    { maxTokens: 64 }, { ...title, stop: ['end'] }, { ...compaction, temperature: 0.5 },
    { ...timeline, maxTokens: 0 }, { ...timeline, purpose: 'other' },
    { ...timeline, purpose: 'auto-review', temperature: 0 },
    ...[0, -1, 0.5, Infinity, NaN].map(maxTokens => ({ ...title, maxTokens })),
  ]) {
    await assert.rejects(collect(adapter.stream({ ...request, ...options })), { code: 'SIWC_UNSUPPORTED_PARAMETER' })
  }
  assert.equal(bodies.length, 0)
  assert.equal(lines[0], '[chatgpt-siwc] purpose=conversation stage=request code=SIWC_UNSUPPORTED_PARAMETER\n')
  assert.ok(lines.includes('[chatgpt-siwc] purpose=auto-review stage=request code=SIWC_UNSUPPORTED_PARAMETER\n'))
})

const delta = (text: string) => ({ type: 'response.output_text.delta', output_index: 0, delta: text })

for (const [options, timeoutMs] of [[title, 30_000], [compaction, 300_000], [timeline, 600_000]] as const) {
  test(`${options.purpose} rejects cumulative UTF-8 overflow and cancels the response`, async t => {
    const lines = stderr(t)
    const prefix = '😀'.repeat(options.maxTokens)
    let signal: AbortSignal | null | undefined
    let success = false
    const { adapter, bodies } = fixture(t, init => {
      signal = init?.signal
      return sse(delta(prefix), delta('!'), completed(prefix + '!'))
    }, { onSuccess: () => { success = true } })
    const chunks: StreamChunk[] = []
    await assert.rejects(async () => {
      for await (const chunk of adapter.stream({ ...request, ...options })) chunks.push(chunk)
    }, { code: 'SIWC_AUXILIARY_OUTPUT_LIMIT' })
    assert.ok(signal?.aborted)
    assert.equal(bodies.length, 1)
    assert.equal(success, false)
    assert.deepEqual(lines, [`[chatgpt-siwc] purpose=${options.purpose} stage=stream code=SIWC_AUXILIARY_OUTPUT_LIMIT\n`])
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === prefix))
    assert.equal(chunks.some(chunk => chunk.type === 'finish' || chunk.type === 'text-delta' && chunk.text === '!'), false)
  })

  test(`${options.purpose} deadline stops a prepared stream before success`, async t => {
    const lines = stderr(t)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { adapter } = fixture(t, () => sse(delta('ok'), completed('ok')))
    const prepared = await adapter.prepareCall(request.provider, request.model)
    const stream = prepared.stream({ ...request, ...options })
    assert.equal((await stream.next()).value?.type, 'block-start')
    t.mock.timers.tick(timeoutMs - 1)
    assert.equal((await stream.next()).value?.type, 'text-delta')
    t.mock.timers.tick(1)
    await assert.rejects(collect(stream), { code: 'SIWC_AUXILIARY_TIMEOUT' })
    assert.deepEqual(lines, [`[chatgpt-siwc] purpose=${options.purpose} stage=stream code=SIWC_AUXILIARY_TIMEOUT\n`])
  })
}

test('timeline reports enforce the configured limit up to the DSH ceiling', async t => {
  const lines = stderr(t)
  const { adapter } = fixture(t, () => sse(completed('😀'.repeat(32_768))))
  await assert.rejects(collect(adapter.stream({ ...request, ...timeline, maxTokens: 32_767 })), { code: 'SIWC_AUXILIARY_OUTPUT_LIMIT' })
  assert.equal((await collect(adapter.stream({ ...request, ...timeline, maxTokens: 32_768 }))).at(-1)?.type, 'finish')
  const larger = fixture(t, () => sse(completed('😀'.repeat(32_769))))
  await assert.rejects(collect(larger.adapter.stream({ ...request, ...timeline, maxTokens: 32_769 })), { code: 'SIWC_AUXILIARY_OUTPUT_LIMIT' })
  assert.equal(lines.length, 2)
})

test('completed-only output obeys a smaller caller limit and the fixed purpose ceiling', async t => {
  const lines = stderr(t)
  const { adapter } = fixture(t, () => sse(completed('字'.repeat(100))))
  for (const options of [{ ...compaction, maxTokens: 2 }, { ...title, maxTokens: 999_999 }, { purpose: title.purpose }]) {
    await assert.rejects(collect(adapter.stream({ ...request, ...options })), { code: 'SIWC_AUXILIARY_OUTPUT_LIMIT' })
  }
  const chunks = await collect(adapter.stream(request))
  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.equal(lines.length, 3)
})

test('auxiliary calls preserve caller and connection cancellation during streaming', async t => {
  const lines = stderr(t)
  for (const source of ['caller', 'connection']) {
    const controller = new AbortController()
    const { adapter } = fixture(t, () => sse(delta('ok'), completed('ok')), {
      connection: async () => ({ id: 'fixture', accessToken: 'synthetic', signal: source === 'connection' ? controller.signal : undefined }),
    })
    const stream = adapter.stream({ ...request, ...title, signal: source === 'caller' ? controller.signal : undefined })
    assert.equal((await stream.next()).value?.type, 'block-start')
    controller.abort(new Error('fixture cancellation'))
    await assert.rejects(collect(stream), /fixture cancellation/)
  }
  assert.deepEqual(lines, [])
})

test('auxiliary deadline cancels a stalled SSE reader, not just the next chunk', async t => {
  const lines = stderr(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let cancelled = false
  const { adapter } = fixture(t, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta('ok'))}\n\n`)) },
    cancel() { cancelled = true },
  })))
  const stream = adapter.stream({ ...request, ...title })
  assert.equal((await stream.next()).value?.type, 'block-start')
  assert.equal((await stream.next()).value?.type, 'text-delta')
  const pending = stream.next()
  t.mock.timers.tick(30_000)
  await assert.rejects(pending, { code: 'SIWC_AUXILIARY_TIMEOUT' })
  assert.equal(cancelled, true)
  assert.deepEqual(lines, ['[chatgpt-siwc] purpose=session-title stage=stream code=SIWC_AUXILIARY_TIMEOUT\n'])
})
