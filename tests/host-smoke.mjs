// Run with Node 24 after building. Arguments: directory containing @deepseek-ai packages, plugin root.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { registerHooks } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const host = resolve(process.argv[2])
const root = resolve(process.argv[3] ?? '.')
const entry = name => pathToFileURL(`${host}/${name}/lib/index.js`).href
const compact = entry('dsh-compaction-basic')
const timeline = entry('dsh-timeline')
// Resolve host peers against the selected DSH, exposing its internal config resolver in memory only.
registerHooks({
  resolve(id, ctx, next) {
    return next(id, id.startsWith('@deepseek-ai/') ? { ...ctx, parentURL: compact } : ctx)
  },
  load(url, ctx, next) {
    const result = next(url, ctx)
    if (url === timeline) return { ...result, source: result.source + '\nexport {summarizeReport};' }
    return url === compact ? { ...result, source: result.source + '\nexport {resolveConfig};' } : result
  },
})
const { BasicCompactionEngine, resolveConfig } = await import(compact)
const { executeSessionTitleLlm, resolveSessionTitleLlmConfig } = await import(entry('dsh-session-title-llm'))
const { Context } = await import(entry('cordis'))
const { default: Llm, createUserMessage } = await import(entry('dsh-llm'))
const { ChatGPTSiwcAdapter } = await import(pathToFileURL(`${root}/lib/provider/adapter.js`))
const route = { provider: 'chatgpt-siwc', model: randomUUID() }
const ctx = new Context()
const sent = []
const report = { progress: ['The offline test passed.'], uncertainties: [], userActions: [] }
let reply = 'Fixture OK'
const adapter = new ChatGPTSiwcAdapter({
  connection: async () => ({id: 'fixture', accessToken: 'synthetic'}),
  authorize: async () => {}, websocket: false,
  fetch: async (url, init) => {
    if (String(url) === 'https://api.openai.com/v1/models') return Response.json({models: [
      {slug: route.model, display_name: 'New model', visibility: 'list', context_window: 128000, input_modalities: ['text']},
      {slug: 'hidden', display_name: 'Hidden', visibility: 'hidden'},
    ]})
    assert.equal(String(url), 'https://api.openai.com/v1/responses')
    const body = JSON.parse(init.body)
    assert.equal(body.model, route.model)
    assert.equal(body.stream, true)
    assert.equal(body.store, false)
    for (const k of ['maxTokens','max_output_tokens']) assert.ok(!(k in body))
    sent.push(body.model)
    const event = {type:'response.completed', response:{id:randomUUID(),status:'completed',output:[{
      id:randomUUID(),type:'message',role:'assistant',content:[{type:'output_text',text:reply}],
    }],usage:{input_tokens:10,output_tokens:3}}}
    return new Response(`data: ${JSON.stringify(event)}\n\n`, {headers:{'content-type':'text/event-stream'}})
  },
})
const session = {id:'fixture',requestHeader:()=>({config:route}),toolHistory:()=>({tools:[],updates:[]}),append(){}}
const agent = {session,options:route,model:{current:()=>route}}
// DSH 0.4 resolves title and timeline routes through an auxiliary model slot.
const slot = {resolve:async primary=>({route:primary,configure:controls=>controls})}
const engine = {ctx, config:resolveConfig(), answeredRoute:{stateOf:()=>route}}
try {
  await ctx.plugin(Llm)
  ctx.llm.registerAdapter([route.provider],adapter)
  assert.deepEqual((await adapter.listModels(route.provider)).map(m=>m.id),[route.model])
  const messages = [createUserMessage({content:[{type:'text',text:'Hello'}],source:{kind:'user'}})]
  const results = await Promise.allSettled([
    BasicCompactionEngine.prototype.summarize.call(engine,{messages,inputTokens:2},agent).then(r=>assert.equal(r.summary[0].text,'Fixture OK')),
    executeSessionTitleLlm(ctx,resolveSessionTitleLlmConfig({maxInputBytes:4096,maxOutputTokens:64,timeoutMs:5000}),
      {route,session,signal:new AbortController().signal},'fixture',
      {slot,messageSeqs:[1],input:'Hello',system:'Title'}).then(r=>assert.equal(r.blocks[0].text,'Fixture OK')),
    (async()=>{ for await (const _ of ctx.llm.stream({...route,messages,sessionId:session.id})) {} })(),
  ])
  for (const [i,res] of results.entries()) console.log(['compaction','title','chat'][i],res.status,res.reason?.message ?? '')
  assert.ok(results.every(r=>r.status==='fulfilled'))
  assert.equal(sent.length,3)
  if (existsSync(new URL(timeline))) {
    const { summarizeReport } = await import(timeline)
    reply = JSON.stringify(report)
    const result = await summarizeReport(ctx.llm, {
      slot, draft: { level: 0, start: 0, end: 1000 }, request: { ...route, messages }, children: [],
      settings: { language: 'en', uiLanguage: 'en', levelPrompts: {}, summaryPrompt: 'Test', maxResponseBytes: 16384, reportMaxTokens: 4096 },
      record: async request => {
        assert.equal(request.purpose, 'timeline-report')
        assert.equal(request.maxTokens, 4096)
      },
    }, AbortSignal.timeout(5000))
    assert.deepEqual(result, report)
    assert.equal(sent.length,4)
    console.log('timeline fulfilled')
  }
} finally { adapter.dispose();await ctx.fiber.dispose() }