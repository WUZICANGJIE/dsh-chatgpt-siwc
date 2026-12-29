import test from 'node:test'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { Peer, type Principal } from '@deepseek-ai/dsh-client-connection'
import {
  CredentialProvider,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRef,
} from '@deepseek-ai/dsh-credentials'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import ChatGPTSiwc from '../src/index.js'
import { ConnectionStore } from '../src/storage/state.js'
import { REMOTE_NAMESPACE, REMOTE_PACKAGE, statusSchema, TYPERT } from '../src/remote.js'

/** The Host fixture persists synthetic grants through their JSON boundary. */
class MemoryCredentials extends CredentialProvider {
  private readonly records = new Map<CredentialKey, string>()
  private readonly references = new Map<CredentialRef, string>()
  private transaction: Promise<unknown> = Promise.resolve()

  constructor(ctx: Context) { super(ctx) }
  async resolve(ref: CredentialRef) {
    const value = this.references.get(ref)
    return value === undefined ? undefined : { value, source: 'memory' }
  }
  async describe(ref: CredentialRef) {
    return { configured: this.references.has(ref), writable: true }
  }
  async set(ref: CredentialRef, value: string) { this.references.set(ref, value) }
  async unset(ref: CredentialRef) { this.references.delete(ref) }
  async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    const json = this.records.get(key)
    return json === undefined ? undefined : JSON.parse(json) as CredentialRecord
  }
  async describeRecord(key: CredentialKey) {
    const record = await this.readRecord(key)
    return { configured: record !== undefined, writable: true, kind: record?.kind }
  }
  async listRecords() {
    return Promise.all([...this.records.keys()].map(async key => ({
      key, kind: (await this.readRecord(key))!.kind,
    })))
  }
  modifyRecord(key: CredentialKey,
    mutate: (record: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    const pending = this.transaction.then(async () => {
      const next = await mutate(await this.readRecord(key))
      if (next !== undefined) this.records.set(key, JSON.stringify(next))
      return this.readRecord(key)
    })
    this.transaction = pending.catch(() => {})
    return pending
  }
  async deleteRecord(key: CredentialKey) { this.records.delete(key) }
}

async function host(profileDir = '/fixture/dsh/profiles/host-fixture'): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(MemoryCredentials)
  ctx.provide('profileContext', {
    name: 'host-fixture', dir: profileDir,
    patchPath: join(profileDir, 'cordis.patch.yml'),
    installAnchor: '/fixture/dsh', cwd: '/fixture/workspace', home: '/fixture/dsh',
    startedBundles: [], overlayPaths: [], telemetryDisabledEnv: undefined,
  })
  ctx.provide('sessions', {
    get: () => undefined,
  } as unknown as SessionStore)
  ctx.provide('attachments', {
    async readImage() { throw new Error('This Host fixture has no images') },
  } as unknown as AttachmentStore)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGatewayService)
  return ctx
}

test('clearContextWindows enforces strict inputs and the same gateway access as setContextWindow', async () => {
  const ctx = await host()
  const owner = new Peer(ctx, {principal: {kind: 'owner'}})
  const guest = new Peer(ctx, {principal: {kind: 'fixture-guest'} as unknown as Principal})
  const invoke = (method: string, args: Record<string, unknown>, peer = owner) =>
    ctx.typertGateway.invoke({namespace: REMOTE_NAMESPACE, method, args, peer})
  try {
    await ctx.plugin(ChatGPTSiwc)
    const store = new ConnectionStore(ctx.credentials, ctx.profileContext.dir, {
      async refresh() { throw new Error('Unexpected refresh') }, async revoke() { throw new Error('Unexpected revoke') },
    })
    await store.connect({schemaVersion: 1, issuer: 'https://auth.openai.com', subject: 'fixture',
      issuedClientId: 'fixture-client', hostId: 'fixture-host', accessToken: 'fixture-access', idToken: 'fixture-id',
      grantedScopes: [], receivedAt: Date.now(), expiresAt: Date.now() + 3600000})
    await store.update(state => { state.contextWindows = {retired: 64000} })
    const accountId = (await store.activeAccountId())!
    const override = {modelId: 'retired', contextWindow: 64000}
    const setting = {accountId, expected: [override]}
    const clear = 'clearContextWindows'
    const denied = {code: 'remote-access/denied'}
    await assert.rejects(invoke('setContextWindow', {setting: {accountId, modelId: 'retired', contextWindow: null}}, guest), denied)
    await assert.rejects(invoke(clear, {setting}, guest), denied)
    await assert.rejects(invoke(clear, {setting, extra: true}), {code: 'gateway/arguments-invalid'})
    for (const invalid of [{accountId}, {...setting, accountId: ''}, {...setting, extra: true},
      {accountId, expected: [override, override]}, {accountId, expected: [{...override, extra: true}]},
      {accountId, expected: [{...override, modelId: ''}]},
      ...[null, '1', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(contextWindow =>
        ({accountId, expected: [{...override, contextWindow}]})),
    ]) {
      await assert.rejects(invoke(clear, {setting: invalid}), {code: 'gateway/input-invalid'})
    }
    await assert.rejects(invoke(clear, {setting: {accountId, expected: []}}), {code: 'SIWC_CONNECTION_CHANGED'})
    assert.deepEqual(statusSchema.parse(await invoke('status', {})).contextWindowOverrides, setting.expected)
    assert.deepEqual(statusSchema.parse(await invoke(clear, {setting})).contextWindowOverrides, [])
    assert.deepEqual((await store.read()).contextWindows, {})
  } finally {
    await guest.dispose()
    await owner.dispose()
    await ctx.fiber.dispose()
  }
})

test('real Cordis Host registers strict Remote methods and releases routing on disposal', async () => {
  const ctx = await host()
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const invoke = (method: string, args: Record<string, unknown> = {}) =>
    ctx.typertGateway.invoke({ namespace: REMOTE_NAMESPACE, method, args, peer })
  try {
    const plugin = ctx.plugin(ChatGPTSiwc)
    await plugin
    assert.ok(ctx.get('chatgptSiwc'))
    assert.deepEqual(ctx.llm.listProviders().map(provider => provider.id), ['chatgpt-siwc'])
    assert.deepEqual(ctx.typert.getPackage(REMOTE_PACKAGE, 'host')?.model,
      { services: [], events: [], objects: [] })
    assert.deepEqual(ctx.typert.local.list().filter(item => item.namespace === REMOTE_NAMESPACE).map(item => item.method).sort(),
      ['status', 'setContextWindow', 'clearContextWindows', 'beginSignIn', 'addAccount', 'switchAccount', 'removeAccount',
        'reauthorizeAccount', 'cancelSignIn', 'signOut', 'refreshModels', 'setBackgroundAllowed'].sort())
    const descriptor = ctx.typert.local.get(`${REMOTE_NAMESPACE}/status`)
    assert.equal(descriptor?.service, REMOTE_NAMESPACE)
    assert.equal(descriptor?.result.mode, 'strict')
    const initial = statusSchema.parse(await invoke('status'))
    assert.equal(initial.authenticated, false)
    assert.equal(initial.planEnabled, false)
    assert.deepEqual(initial.models, [])
    assert.deepEqual(initial.contextWindowOverrides, [])
    const override = {modelId: 'retired', contextWindow: 64000}
    assert.ok(statusSchema.safeParse({...initial, contextWindowOverrides: [override]}).success)
    for (const overrides of [[{...override, accessToken: 'fixture'}], [{...override, contextWindow: null}], [override, override]]) {
      assert.equal(statusSchema.safeParse({...initial, contextWindowOverrides: overrides}).success, false)
    }
    assert.equal(initial.allowBackground, true)

    await assert.rejects(invoke('status', { accessToken: 'fixture-unknown-field' }))
    await assert.rejects(invoke('setBackgroundAllowed', { allowed: 'true' }))
    for (const method of ['refreshQuota', 'queryDiagnostics', 'probeModel']) {
      assert.equal(ctx.typert.local.get(`${REMOTE_NAMESPACE}/${method}`), undefined)
      await assert.rejects(invoke(method))
    }
    for (const key of ['diagnostics', 'usage', 'quota']) {
      assert.equal(Object.hasOwn(initial, key), false)
      assert.equal(statusSchema.safeParse({...initial, [key]: {}}).success, false)
    }
    assert.equal(statusSchema.parse(await invoke('status')).allowBackground, true)
    assert.equal(statusSchema.parse(await invoke('setBackgroundAllowed', { allowed: true })).allowBackground, true)

    await plugin.dispose()
    assert.equal(ctx.get('chatgptSiwc'), undefined)
    assert.deepEqual(ctx.llm.listProviders(), [])
    assert.equal(ctx.typert.local.get(`${REMOTE_NAMESPACE}/status`), undefined)
    assert.equal(ctx.typert.getPackage(REMOTE_PACKAGE, 'host'), undefined)
    await assert.rejects(invoke('status'))

    const restarted = ctx.plugin(ChatGPTSiwc)
    await restarted
    assert.equal(statusSchema.parse(await invoke('status')).allowBackground, true)
    assert.equal(ctx.typert.local.list().filter(item => item.namespace === REMOTE_NAMESPACE).length,
      TYPERT.invocations.length)
    await restarted.dispose()
    assert.deepEqual(ctx.llm.listProviders(), [])
  } finally {
    await peer.dispose()
    await ctx.fiber.dispose()
  }
})
