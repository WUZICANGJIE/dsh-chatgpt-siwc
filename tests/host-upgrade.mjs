// Node 24: host @deepseek-ai directory, profile's @deepseek-ai directory, installed plugin root.
// Only the connector imports the profile copy of Typert, as after an in-place DSH upgrade.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [host, profile, root] = process.argv.slice(2).map(p => resolve(p))
assert.ok(host && profile && root, 'Expected host, profile and installed plugin paths')
const entry = (dir, name) => pathToFileURL(join(dir, name, 'lib/index.js')).href
const plugin = pathToFileURL(join(root, 'lib/index.js')).href
const prefix = pathToFileURL(join(root, 'lib')).href + '/'
const hostEntry = name => entry(host, name)
let protocolResolved = false
registerHooks({
  resolve(id, context, next) {
    if (!context.parentURL?.startsWith(prefix) || !id.startsWith('@deepseek-ai/')) return next(id, context)
    if (id === '@deepseek-ai/dsh-typert-protocol') {
      protocolResolved = true
      return next(entry(profile, 'dsh-typert-protocol'), context)
    }
    return next(id, { ...context, parentURL: hostEntry('dsh-llm') })
  },
})
const { Context } = await import(hostEntry('cordis'))
const { default: Connector } = await import(plugin)
const { Peer } = await import(hostEntry('dsh-client-connection'))
const ctx = new Context()
const dir = mkdtempSync(join(tmpdir(), 'siwc-test-'))
try {
  ctx.provide('profileContext', { name: 'test', dir })
  ctx.provide('sessions', { get: () => undefined })
  ctx.provide('attachments', {})
  ctx.provide('credentials', { readRecord: async () => undefined, listRecords: async () => [] })
  for (const name of ['dsh-llm', 'dsh-typert-registry', 'dsh-api-remote-access', 'dsh-api-gateway']) {
    await ctx.plugin((await import(hostEntry(name))).default)
  }
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const restricted = new Peer(ctx, { principal: { kind: 'test-unprivileged' } })
  const invoke = args => ctx.typertGateway.invoke({ namespace: 'chatgptSiwc', method: 'status', args, peer })
  for (let pass = 0; pass < 2; pass++) {
    const handle = ctx.plugin(Connector)
    await handle
    assert.ok(protocolResolved && ctx.get('chatgptSiwc'))
    assert.deepEqual(ctx.llm.listProviders().map(p => p.id), ['chatgpt-siwc'])
    assert.equal((await invoke({})).authenticated, false)
    await assert.rejects(invoke({ unexpected: true }))
    await assert.rejects(ctx.typertGateway.invoke({
      namespace: 'chatgptSiwc', method: 'status', args: {}, peer: restricted,
    }), { code: 'remote-access/denied' })
    await handle.dispose()
    assert.equal(ctx.get('chatgptSiwc'), undefined)
    assert.equal(ctx.typert.local.get('chatgptSiwc/status'), undefined)
    assert.deepEqual(ctx.llm.listProviders(), [])
  }
  await restricted.dispose()
  await peer.dispose()
  console.log('PASS: activate, status, strict argument validation, access denial, disposal and reactivation')
} finally {
  await ctx.fiber.dispose()
  rmSync(dir, { recursive: true, force: true })
}
