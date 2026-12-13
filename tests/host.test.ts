import test from 'node:test'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import {
  CredentialProvider,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRef,
} from '@deepseek-ai/dsh-credentials'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { SessionStore } from '@deepseek-ai/dsh-session'
import ChatGPTSiwc from '../src/index.js'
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
    startedBundles: [], overlays: [], telemetryDisabledEnv: undefined,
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
      ['status', 'setContextWindow', 'beginSignIn', 'addAccount', 'switchAccount', 'removeAccount', 'reauthorizeAccount',
        'cancelSignIn', 'signOut', 'refreshModels', 'setBackgroundAllowed'].sort())
    const descriptor = ctx.typert.local.get(`${REMOTE_NAMESPACE}/status`)
    assert.equal(descriptor?.service, REMOTE_NAMESPACE)
    assert.equal(descriptor?.result.mode, 'strict')
    const initial = statusSchema.parse(await invoke('status'))
    assert.equal(initial.authenticated, false)
    assert.equal(initial.planEnabled, false)
    assert.deepEqual(initial.models, [])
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
