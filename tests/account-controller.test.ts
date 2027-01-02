import assert from 'node:assert/strict'
import test from 'node:test'
import type { CredentialKey, CredentialProvider, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Controller } from '../src/api/controller.js'
import { AuthError, SiwcAuth, type Credential, type SignInAttempt, type SignInOptions } from '../src/auth/index.js'
import { ConnectionStore, deriveReplayScope } from '../src/storage/state.js'

function assertJsonValue(value: unknown): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('credentials-local: payload holds a value JSON cannot represent')
    return
  }
  if (Array.isArray(value)) { for (const item of value) assertJsonValue(item); return }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) throw new TypeError('credentials-local: payload holds a value JSON cannot represent')
    for (const entry of Object.values(value)) assertJsonValue(entry)
    return
  }
  throw new TypeError('credentials-local: payload holds a value JSON cannot represent')
}

class MemoryCredentials implements Pick<CredentialProvider, 'readRecord' | 'modifyRecord'> {
  writes = 0
  failWrite = false
  private records = new Map<CredentialKey, string>()
  private transaction: Promise<unknown> = Promise.resolve()
  async readRecord(key: CredentialKey): Promise<CredentialRecord | undefined> {
    const value = this.records.get(key)
    return value === undefined ? undefined : JSON.parse(value)
  }
  modifyRecord(key: CredentialKey, mutate: (value: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) {
    const operation = this.transaction.then(async () => {
      const next = await mutate(await this.readRecord(key))
      if (next !== undefined) {
        if (next.kind === 'grant') assertJsonValue(next.payload)
        if (this.failWrite) throw new Error('Fixture storage failure')
        this.records.set(key, JSON.stringify(next))
        this.writes++
      }
      return this.readRecord(key)
    })
    this.transaction = operation.catch(() => {})
    return operation
  }
}

function credential(name: string): Credential {
  return {schemaVersion: 1, issuer: 'https://auth.openai.com', subject: `fixture-${name}`,
    issuedClientId: `fixture-client-${name}`, hostId: 'fixture-host', displayEmail: `${name}@example.invalid`,
    accessToken: `fixture-access-${name}`, refreshToken: `fixture-refresh-${name}`, idToken: `fixture-identity-${name}`,
    grantedScopes: ['chatgpt.tokens.use.direct'], receivedAt: Date.now(), expiresAt: Date.now() + 3_600_000}
}

type Attempt = SignInAttempt & {resolve(value: Credential): void; reject(error: Error): void; cancelled: boolean}
class FixtureAuth extends SiwcAuth {
  readonly inputs: SignInOptions[] = []
  readonly attempts: Attempt[] = []
  readonly revoked: string[] = []
  override async beginSignIn(options: SignInOptions): Promise<SignInAttempt> {
    this.inputs.push(options)
    let resolve!: (value: Credential) => void
    let reject!: (error: Error) => void
    const completion = new Promise<Credential>((yes, no) => { resolve = yes; reject = no })
    const attempt: Attempt = {attemptId: `fixture-attempt-${this.attempts.length}`, authorizationUrl: 'https://fixture.invalid/login',
      completion, resolve, reject, cancelled: false, cancel() { this.cancelled = true }}
    this.attempts.push(attempt)
    return attempt
  }
  override async refresh(value: Credential): Promise<Credential> { return value }
  override async revoke(value: Credential): Promise<void> { this.revoked.push(value.subject) }
}

async function fixture(beforeCatalog?: () => Promise<Response | void>) {
  const originalFetch = globalThis.fetch
  const signals: {account: string; signal?: AbortSignal | null}[] = []
  globalThis.fetch = async (input, init) => {
    const account = new Headers(init?.headers).get('authorization')?.endsWith('-b') ? 'b' : 'a'
    if (String(input).endsWith('/models')) {
      signals.push({account, signal: init?.signal})
      const response = await beforeCatalog?.()
      if (response) return response
      return Response.json({models: [{slug: `model-${account}`, display_name: `Model ${account}`, visibility: 'list', context_window: 128000, max_context_window: 256000}]})
    }
    assert.equal(String(input), 'https://api.openai.com/v1/responses')
    return new Response(`data: ${JSON.stringify({type: 'response.completed', response: {
      id: `fixture-response-${account}`, output: [{type: 'message', id: 'fixture-message', role: 'assistant',
        content: [{type: 'output_text', text: 'OK'}]}], usage: {input_tokens: 12, output_tokens: 3,
          input_tokens_details: {cached_tokens: 4}}}})}\n\n`, {headers: {'content-type': 'text/event-stream'}})
  }
  const auth = new FixtureAuth()
  const credentials = new MemoryCredentials()
  const store = new ConnectionStore(credentials, '/fixture/controller-profile', auth)
  await store.connect(credential('a'))
  const a = (await store.activeAccountId())!
  const controller = new Controller(store, () => undefined, undefined, auth, async () => {})
  return {controller, store, credentials, auth, signals, a,
    async close() { await controller.dispose(); globalThis.fetch = originalFetch }}
}

async function finishLogin(controller: Controller): Promise<void> {
  for (let count = 0; count < 20; count++) {
    await new Promise(resolve => setImmediate(resolve))
    if (!(await controller.status()).signingIn) return
  }
  assert.fail('Fixture login did not settle')
}

test('a sign-in poll cannot finish before the first model catalog settles', async () => {
  let start!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  const value = await fixture(() => { start(); return blocked })
  try {
    const {controller, auth, signals} = value
    await controller.signOut()
    await controller.addAccount()
    auth.attempts[0].resolve(credential('b'))
    await started
    const poll = await controller.status()
    assert.equal(poll.authenticated, true)
    assert.deepEqual(poll.models, [])
    assert.equal(poll.signingIn, true, 'the client must keep polling during the Host catalog read')
    const listing = controller.adapter.listModels('chatgpt-siwc')
    await new Promise(resolve => setImmediate(resolve))
    release()
    assert.deepEqual((await listing).map(model => model.id), ['model-b'])
    await finishLogin(controller)
    assert.deepEqual((await controller.status()).models.map(model => model.id), ['model-b'])
    assert.equal(signals.length, 1)
  } finally { release(); await value.close() }
})

test('settings can use the active DSH adapter catalog without a second GET', async () => {
  const value = await fixture()
  try {
    const {controller, a, store, signals} = value
    await controller.adapter.listModels('chatgpt-siwc')
    assert.deepEqual((await controller.status()).models.map(model => model.id), ['model-a'])
    const saved = await controller.setContextWindow({accountId: a, modelId: 'model-a', contextWindow: 64000})
    assert.equal(saved.models[0].contextWindow, 64000)
    assert.equal(saved.models[0].defaultContextWindow, 128000)
    assert.equal(signals.length, 1)
    await store.connect(credential('b'))
    assert.deepEqual((await controller.status()).models, [])
  } finally { await value.close() }
})

test('empty sign-in catalogs retain the cold status shape and no grant skips the GET', async () => {
  const value = await fixture(async () => Response.json({models: []}))
  try {
    const {controller, auth, signals} = value
    const cold = await controller.status()
    await controller.addAccount()
    auth.attempts[0].resolve(credential('b'))
    await finishLogin(controller)
    const empty = await controller.status()
    assert.deepEqual(empty.models, [])
    assert.deepEqual(Object.keys(empty).sort(), Object.keys(cold).sort())
    await controller.addAccount()
    auth.attempts[1].resolve({...credential('c'), grantedScopes: []})
    await finishLogin(controller)
    assert.equal((await controller.status()).planEnabled, false)
    assert.equal(signals.length, 1)
  } finally { await value.close() }
})

test('a failed login catalog settles with a retryable error and releases the shared request', async () => {
  let fail = true
  const value = await fixture(async () => fail ? Response.json({invalid: true}) : undefined)
  try {
    const {controller, auth, signals} = value
    await controller.addAccount()
    auth.attempts[0].resolve(credential('b'))
    await finishLogin(controller)
    const failed = await controller.status()
    assert.equal(failed.authenticated, true)
    assert.equal(failed.availability, 'unavailable')
    assert.equal(failed.error, 'ChatGPT 模型目录格式错误。')
    assert.equal(signals.length, 1)
    fail = false
    const [listed, retried] = await Promise.all([controller.adapter.listModels('chatgpt-siwc'), controller.refreshModels()])
    assert.equal(signals.length, 2)
    assert.equal(retried.error, undefined)
    assert.equal(retried.models[0].id, 'model-b')
    assert.equal(listed[0].id, 'model-b')
  } finally { await value.close() }
})

test('late inference discovery cannot replace a refreshed catalog or invalidate its settings', async () => {
  let release!: (response: Response) => void
  const old = new Promise<Response>(resolve => { release = resolve })
  let reads = 0
  const value = await fixture(async () => ++reads === 1 ? old : undefined)
  try {
    const {controller, a} = value
    const resolving = controller.adapter.resolveModel('chatgpt-siwc', 'old-model')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await controller.refreshModels()).models[0].id, 'model-a')
    release(Response.json({models: [{slug: 'old-model', display_name: 'Old', visibility: 'list'}]}))
    assert.equal((await resolving).id, 'old-model')
    assert.equal((await controller.status()).models[0].id, 'model-a')
    const saved = await controller.setContextWindow({accountId: a, modelId: 'model-a', contextWindow: 64000})
    assert.equal(saved.models[0].contextWindow, 64000)
  } finally { await value.close() }
})

test('a poll started before login cannot report completion with a signed-out snapshot', async () => {
  const value = await fixture()
  try {
    const {controller, store, auth} = value
    await controller.signOut()
    await controller.addAccount()
    const snapshot = store.snapshot.bind(store)
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    store.snapshot = async () => {
      store.snapshot = snapshot
      const previous = await snapshot()
      await blocked
      return previous
    }
    const poll = controller.status()
    await new Promise(resolve => setImmediate(resolve))
    auth.attempts[0].resolve(credential('b'))
    await finishLogin(controller)
    release()
    const result = await poll
    assert.ok(result.signingIn || result.authenticated, 'a stale snapshot must not stop polling')
    const settled = result.signingIn ? await controller.status() : result
    assert.equal(settled.signingIn, false)
    assert.equal(settled.models[0].id, 'model-b')
  } finally { await value.close() }
})

test('adding another account keeps the old account live until OAuth completes', async () => {
  const value = await fixture()
  try {
    const pending = await value.controller.addAccount()
    assert.equal(pending.signingIn, true)
    assert.equal(pending.activeAccountId, value.a)
    assert.equal(value.auth.inputs[0].registration, undefined)
    assert.equal((await value.controller.adapter.prepareCall('chatgpt-siwc', 'model-a')).model.id, 'model-a')
    const oldSignal = value.signals.at(-1)!.signal!
    value.auth.attempts[0].resolve(credential('b'))
    await finishLogin(value.controller)
    const status = await value.controller.status()
    assert.notEqual(status.activeAccountId, value.a)
    assert.equal(status.accounts.length, 2)
    assert.ok(status.accounts.every(account => account.authenticated))
    assert.equal(status.email, 'b@example.invalid')
    assert.deepEqual(status.models.map(model => model.id), ['model-b'])
    assert.equal(oldSignal.aborted, true)
  } finally { await value.close() }
})

test('reauthorizing a saved account uses its registration and a failed login preserves the active account', async () => {
  const value = await fixture()
  try {
    await value.store.connect(credential('b'))
    const b = (await value.store.activeAccountId())!
    await value.controller.reauthorizeAccount(value.a)
    assert.equal(value.auth.inputs[0].registration?.subject, 'fixture-a')
    assert.equal(value.auth.inputs[0].registration?.issuedClientId, 'fixture-client-a')
    assert.equal(value.auth.inputs[0].registration?.idToken, 'fixture-identity-a')
    value.auth.attempts[0].reject(new AuthError('access_denied', 'Fixture login declined'))
    await finishLogin(value.controller)
    const status = await value.controller.status()
    assert.equal(status.activeAccountId, b)
    assert.equal(status.authenticated, true)
    assert.equal(status.error, 'Fixture login declined')
    assert.equal((await value.store.accounts()).length, 2)
  } finally { await value.close() }
})

test('switching cancels the old connection and signing out only clears the selected account', async () => {
  const value = await fixture()
  try {
    await value.store.connect(credential('b'))
    const b = (await value.store.activeAccountId())!
    await value.controller.adapter.prepareCall('chatgpt-siwc', 'model-b')
    const bSignal = value.signals.at(-1)!.signal!
    const switched = await value.controller.switchAccount(value.a)
    assert.equal(bSignal.aborted, true)
    assert.equal(switched.activeAccountId, value.a)
    assert.deepEqual(switched.models.map(model => model.id), ['model-a'])
    const aSignal = value.signals.at(-1)!.signal!
    const inactiveExit = await value.controller.removeAccount(b)
    assert.equal(aSignal.aborted, false)
    assert.equal(inactiveExit.activeAccountId, value.a)
    assert.equal(inactiveExit.accounts.find(account => account.id === b)?.authenticated, false)
    assert.deepEqual(value.auth.revoked, ['fixture-b'])
    assert.equal((await value.store.returningRegistration(b))?.issuedClientId, 'fixture-client-b')
    const exited = await value.controller.signOut()
    assert.equal(aSignal.aborted, true)
    assert.equal(exited.authenticated, false)
    assert.deepEqual(value.auth.revoked, ['fixture-b', 'fixture-a'])
  } finally { await value.close() }
})

test('cancelled or superseded login completions cannot replace the active account', async () => {
  const value = await fixture()
  try {
    await value.controller.addAccount()
    await value.controller.cancelSignIn()
    assert.equal(value.auth.attempts[0].cancelled, true)
    value.auth.attempts[0].resolve(credential('b'))
    await finishLogin(value.controller)
    assert.equal((await value.controller.status()).activeAccountId, value.a)
    await value.controller.addAccount()
    await value.controller.addAccount()
    assert.equal(value.auth.attempts[1].cancelled, true)
    value.auth.attempts[1].resolve(credential('b'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await value.controller.status()).activeAccountId, value.a)
    await value.controller.cancelSignIn()
    value.auth.attempts[2].resolve(credential('b'))
    await finishLogin(value.controller)
    assert.equal((await value.controller.status()).accounts.length, 1)
  } finally { await value.close() }
})

test('a completed stream leaves no per-account statistics in state or settings', async () => {
  const value = await fixture()
  try {
    await value.controller.setBackgroundAllowed(true)
    const call = await value.controller.adapter.prepareCall('chatgpt-siwc', 'model-a')
    for await (const _chunk of call.stream({provider: 'chatgpt-siwc', model: 'model-a',
      messages: [{role: 'user', content: [{type: 'text', text: 'Fixture request'}]}]})) {}
    await value.store.connect(credential('b'))
    const b = (await value.store.activeAccountId())!
    await value.controller.switchAccount(b)
    assert.equal('usage' in await value.controller.status(), false)
    const restored = await value.controller.switchAccount(value.a)
    assert.equal('usage' in restored, false)
    assert.equal('usage' in await value.store.read(), false)
  } finally { await value.close() }
})

test('signing out the active account selects another saved connection and its model catalog', async () => {
  const value = await fixture()
  try {
    await value.store.connect(credential('b'))
    await value.controller.refreshModels()
    const previousSignal = value.signals.at(-1)!.signal!
    const status = await value.controller.signOut()
    assert.equal(previousSignal.aborted, true)
    assert.equal(status.activeAccountId, value.a)
    assert.equal(status.authenticated, true)
    assert.deepEqual(status.models.map(model => model.id), ['model-a'])
    assert.deepEqual(status.accounts.map(account => account.authenticated), [true, false])
  } finally { await value.close() }
})

test('status lists all stored context windows for only the active account, even without a catalog', async () => {
  const value = await fixture()
  try {
    const {store, controller, a} = value
    await store.update(state => { state.contextWindows = {'retired-a': 64000} })
    const initial = await controller.status()
    assert.deepEqual(initial.models, [])
    assert.deepEqual(initial.contextWindowOverrides, [{modelId: 'retired-a', contextWindow: 64000}])
    await store.connect(credential('b'))
    assert.deepEqual((await controller.status()).contextWindowOverrides, [])
    await store.update(state => { state.contextWindows = {'retired-b': 32000} })
    const switched = await controller.switchAccount(a)
    assert.deepEqual(switched.contextWindowOverrides, initial.contextWindowOverrides)
    const saved = await controller.setContextWindow({accountId: a, modelId: 'model-a', contextWindow: 192000})
    assert.deepEqual(saved.contextWindowOverrides, [
      {modelId: 'retired-a', contextWindow: 64000}, {modelId: 'model-a', contextWindow: 192000},
    ])
  } finally { await value.close() }
})

test('only an existing override can be reset outside the current model catalog', async () => {
  const value = await fixture()
  try {
    const {controller, store, a} = value
    await store.update(state => { state.contextWindows = {retired: 64000, 'model-a': 96000} })
    await controller.refreshModels()
    const reset = {accountId: a, modelId: 'retired', contextWindow: null}
    const unavailable = {code: 'SIWC_MODEL_UNAVAILABLE'}
    await assert.rejects(controller.setContextWindow({...reset, contextWindow: 32000}), unavailable)
    await assert.rejects(controller.setContextWindow({...reset, modelId: 'constructor'}), unavailable)
    await assert.rejects(controller.setContextWindow({...reset, accountId: 'another'}), {code: 'SIWC_CONNECTION_CHANGED'})
    const result = await controller.setContextWindow(reset)
    assert.deepEqual(result.contextWindowOverrides, [{modelId: 'model-a', contextWindow: 96000}])
    await assert.rejects(controller.setContextWindow(reset), unavailable)
    assert.deepEqual((await store.read()).contextWindows, {'model-a': 96000})
  } finally { await value.close() }
})

test('clearContextWindows restores defaults in one persisted write for just the active account', async () => {
  const value = await fixture()
  try {
    const {controller, store, a, credentials} = value
    await store.connect(credential('b'))
    const b = (await store.activeAccountId())!
    await store.update(state => { state.contextWindows = {retired: 32000} })
    await controller.switchAccount(a)
    await store.update(state => {
      state.allowBackground = false
      state.cacheSettings = {ttl: '12h'}
      state.contextWindows = {retired: 64000}
    })
    const saved = await controller.setContextWindow({accountId: a, modelId: 'model-a', contextWindow: 192000})
    const preparedWindow = async () => (await controller.adapter.prepareCall('chatgpt-siwc', 'model-a')).model.context?.contextWindow
    assert.equal(await preparedWindow(), 192000)
    const before = await store.read()
    const writes = credentials.writes
    const cleared = await controller.clearContextWindows({accountId: a, expected: [...saved.contextWindowOverrides!].reverse()})
    assert.equal(credentials.writes, writes + 1)
    assert.deepEqual(cleared.contextWindowOverrides, [])
    assert.equal(cleared.models[0].contextWindowOverride, undefined)
    assert.equal(cleared.models[0].contextWindow, 128000)
    assert.equal(await preparedWindow(), 128000)
    assert.equal((await controller.adapter.resolveModel('chatgpt-siwc', 'model-a')).context?.contextWindow, 128000)
    const reopened = new ConnectionStore(credentials, '/fixture/controller-profile', value.auth)
    assert.deepEqual(await reopened.read(), {...before, contextWindows: {}})
    assert.deepEqual((await controller.switchAccount(b)).contextWindowOverrides, [{modelId: 'retired', contextWindow: 32000}])
  } finally { await value.close() }
})

test('clearContextWindows rejects stale or duplicate snapshots, including queued edits and account switches', async () => {
  const value = await fixture()
  try {
    const {controller, store, a, credentials} = value
    await store.connect(credential('b'))
    const b = (await store.activeAccountId())!
    const original = {'model-a': 96000, retired: 64000}
    await store.update(state => { state.contextWindows = original })
    await controller.switchAccount(a)
    await store.update(state => { state.contextWindows = original })
    const expected = (await controller.status()).contextWindowOverrides!
    const changed = {code: 'SIWC_CONNECTION_CHANGED'}
    const writes = credentials.writes
    for (const snapshot of [[], expected.slice(1), [expected[0], expected[0]],
      [expected[0], {...expected[1], modelId: 'other'}], [...expected, {modelId: 'extra', contextWindow: 32000}]]) {
      await assert.rejects(controller.clearContextWindows({accountId: a, expected: snapshot}), changed)
    }
    assert.equal(credentials.writes, writes)
    const edit = controller.setContextWindow({accountId: a, modelId: 'model-a', contextWindow: 192000})
    await assert.rejects(controller.clearContextWindows({accountId: a, expected}), changed)
    const updated = await edit
    assert.deepEqual((await store.read()).contextWindows, {...original, 'model-a': 192000})
    const switching = controller.switchAccount(b)
    await assert.rejects(controller.clearContextWindows({accountId: a, expected}), changed)
    await switching
    assert.deepEqual((await store.read()).contextWindows, original)
    await controller.signOut()
    await assert.rejects(controller.clearContextWindows({accountId: b, expected}), changed)
    await controller.signOut()
    await assert.rejects(controller.clearContextWindows({accountId: a, expected: updated.contextWindowOverrides!}), changed)
    assert.deepEqual((await store.read()).contextWindows, {...original, 'model-a': 192000})
  } finally { await value.close() }
})

test('clearContextWindows compares inside the storage transaction and never reports a failed commit as success', async () => {
  const value = await fixture()
  try {
    const {controller, store, a, credentials} = value
    await store.update(state => { state.contextWindows = {retired: 64000} })
    const expected = (await controller.status()).contextWindowOverrides!
    // Another writer holds the transaction while the clear is submitted against the old snapshot.
    const pending = store.update(async state => {
      await new Promise(resolve => setImmediate(resolve))
      state.contextWindows.extra = 32000
    })
    await assert.rejects(controller.clearContextWindows({accountId: a, expected}), {code: 'SIWC_CONNECTION_CHANGED'})
    await pending
    const latest = (await controller.status()).contextWindowOverrides!
    assert.equal(latest.length, 2)
    credentials.failWrite = true
    await assert.rejects(controller.clearContextWindows({accountId: a, expected: latest}), /Fixture storage failure/)
    assert.deepEqual((await controller.status()).contextWindowOverrides, latest)
    credentials.failWrite = false
    assert.deepEqual((await controller.clearContextWindows({accountId: a, expected: latest})).contextWindowOverrides, [])
  } finally { await value.close() }
})

test('context window settings persist per account and feed DSH model resolution', async () => {
  const value = await fixture()
  try {
    await value.controller.refreshModels()
    const setting = {accountId: value.a, modelId: 'model-a', contextWindow: 192000}
    const saved = await value.controller.setContextWindow(setting)
    assert.equal(saved.models[0].contextWindow, 192000)
    assert.equal(saved.models[0].defaultContextWindow, 128000)
    assert.equal(saved.models[0].maxContextWindow, 256000)
    assert.equal((await value.controller.adapter.resolveModel('chatgpt-siwc', 'model-a')).context?.contextWindow, 192000)
    assert.equal((await value.controller.adapter.prepareCall('chatgpt-siwc', 'model-a')).model.context?.contextWindow, 192000)
    const restarted = new Controller(value.store, () => undefined, undefined, value.auth, async () => {})
    try {
      assert.equal((await restarted.adapter.resolveModel('chatgpt-siwc', 'model-a')).context?.contextWindow, 192000)
    } finally { await restarted.dispose() }
    await assert.rejects(value.controller.setContextWindow({...setting, contextWindow: 300000}), {code: 'SIWC_INVALID_CONTEXT_WINDOW'})
    await value.store.connect(credential('b'))
    const b = (await value.store.activeAccountId())!
    await value.controller.switchAccount(b)
    await assert.rejects(value.controller.setContextWindow({...setting, modelId: 'model-b'}), {code: 'SIWC_CONNECTION_CHANGED'})
    assert.equal((await value.controller.adapter.resolveModel('chatgpt-siwc', 'model-b')).context?.contextWindow, 128000)
    await value.controller.switchAccount(value.a)
    assert.equal((await value.controller.status()).models[0].contextWindowOverride, 192000)
    const restored = await value.controller.setContextWindow({...setting, contextWindow: null})
    assert.equal(restored.models[0].contextWindowOverride, undefined)
    assert.equal((await value.controller.adapter.resolveModel('chatgpt-siwc', 'model-a')).context?.contextWindow, 128000)
  } finally { await value.close() }
})

test('cacheSettings persist, probe capabilities, hydrate across Controller restart, and fallback on unsupported parameters', async () => {
  const originalFetch = globalThis.fetch
  const bodies: Record<string, unknown>[] = []
  let failCacheOptionsOnce = false
  let responseSeq = 0
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/models')) {
      return Response.json({ models: [{ slug: 'model-a', display_name: 'Model A', visibility: 'list' }] })
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    bodies.push(body)
    responseSeq++
    if (failCacheOptionsOnce && body.prompt_cache_options) {
      failCacheOptionsOnce = false
      return new Response(`data: ${JSON.stringify({
        type: 'response.failed',
        response: {
          id: `resp-err-${responseSeq}`,
          error: { code: 'unknown_parameter', param: 'prompt_cache_options', message: 'Unsupported parameter: prompt_cache_options' },
        },
      })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response(`data: ${JSON.stringify({
      type: 'response.completed',
      response: {
        id: `resp-ok-${responseSeq}`,
        output: [{ type: 'message', id: `msg-${responseSeq}`, role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
        usage: { input_tokens: 15, output_tokens: 3, input_tokens_details: { cached_tokens: 5 } },
      },
    })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  }
  const credentials = new MemoryCredentials()
  const auth = new FixtureAuth()
  const profileDir = '/fixture/cache-settings-profile'
  try {
    const store1 = new ConnectionStore(credentials, profileDir, auth)
    await store1.connect(credential('a'))
    const accountId = (await store1.activeAccountId())!
    const replayScope = deriveReplayScope(store1.profileScope, accountId, 1)
    const controller1 = new Controller(store1, () => ({ origin: 'user' }), undefined, auth, async () => {}, undefined, {
      sessionScope: profileDir, websocket: false,
    })

    const updated = await store1.setCacheSettings({
      ttl: '12h',
      configurationUpdate: true,
      toolAdditions: true,
    })
    assert.deepEqual(updated.cacheSettings, {
      ttl: '12h',
      configurationUpdate: true,
      toolAdditions: true,
    })

    const user1 = { role: 'user' as const, content: [{ type: 'text' as const, text: 'Turn 1' }] }
    const assembler1 = new BlockAssembler()
    const call1 = await controller1.adapter.prepareCall('chatgpt-siwc', 'model-a')
    for await (const chunk of call1.stream({
      provider: 'chatgpt-siwc', model: 'model-a', sessionId: SessionId('sess-cache'), messages: [user1],
    })) {
      assembler1.push(chunk)
    }
    assert.deepEqual(bodies[0].prompt_cache_options, { mode: 'implicit', ttl: '12h' })
    assert.equal((await store1.readCapability(accountId, 1, 'model-a', 'prompt_cache_options'))?.status, 'supported')
    assert.equal((await store1.readCapability(accountId, 1, 'model-a', 'prompt_cache_options'))?.projectionVersion, 2)
    assert.equal(await store1.readCapability(accountId, 1, 'model-a', 'configuration_update'), undefined)
    assert.equal(await store1.readCapability(accountId, 1, 'model-a', 'additional_tools'), undefined)

    const assistant1 = assembler1.message({
      provider: 'chatgpt-siwc', model: 'model-a', replayState: assembler1.replayState,
    })
    await controller1.dispose()

    const store2 = new ConnectionStore(credentials, profileDir, auth)
    const controller2 = new Controller(store2, () => ({ origin: 'user' }), undefined, auth, async () => {}, undefined, {
      sessionScope: profileDir, websocket: false,
    })
    try {
      // A status request on reconnect hydrates the in-memory capability cache.
      await controller2.status()
      const status2 = await store2.read()
      assert.deepEqual(status2.cacheSettings, {
        ttl: '12h',
        configurationUpdate: true,
        toolAdditions: true,
      })
      assert.equal(controller2.adapter.capabilities.status(replayScope, 'model-a', 'prompt_cache_options'), 'supported')

      failCacheOptionsOnce = true
      const user2 = { role: 'user' as const, content: [{ type: 'text' as const, text: 'Turn 2' }] }
      const chunks2 = []
      const call2 = await controller2.adapter.prepareCall('chatgpt-siwc', 'model-a')
      for await (const chunk of call2.stream({
        provider: 'chatgpt-siwc', model: 'model-a', sessionId: SessionId('sess-cache'), messages: [user1, assistant1, user2],
      })) {
        chunks2.push(chunk)
      }
      assert.ok(chunks2.some(chunk => chunk.type === 'finish'))
      assert.equal(bodies.length, 3)
      assert.deepEqual(bodies[1].prompt_cache_options, {
        mode: 'implicit',
        ttl: '12h',
      })
      assert.equal('prompt_cache_options' in bodies[2], false)
      assert.equal(controller2.adapter.capabilities.status(replayScope, 'model-a', 'prompt_cache_options'), 'unsupported')
      assert.equal((await store2.readCapability(accountId, 1, 'model-a', 'prompt_cache_options'))?.status, 'unsupported')
    } finally {
      await controller2.dispose()
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('authorize re-reads latest storage state and blocks POST if background consent or sign-in changes mid-read', async () => {
  for (const mode of ['disable-background', 'sign-out'] as const) {
    const originalFetch = globalThis.fetch
    let postCount = 0
    globalThis.fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return Response.json({ models: [{ slug: 'model-a', display_name: 'Model A', visibility: 'list' }] })
      }
      postCount++
      return new Response(`data: ${JSON.stringify({ type: 'response.completed', response: {
        id: 'resp-unexpected', output: [{ type: 'message', id: 'msg-unexpected', role: 'assistant',
          content: [{ type: 'output_text', text: 'OK' }] }], usage: { input_tokens: 1, output_tokens: 1 },
      } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    }
    const auth = new FixtureAuth()
    const credentials = new MemoryCredentials()
    const profileDir = `/fixture/auth-freshness-${mode}`
    const store = new ConnectionStore(credentials, profileDir, auth)
    const otherStore = new ConnectionStore(credentials, profileDir, auth)
    await store.connect(credential('a'))
    const controller = new Controller(store, () => undefined, undefined, auth, async () => {}, undefined, {
      sessionScope: profileDir, websocket: false,
    })
    try {
      await controller.refreshModels()
      const origRead = credentials.readRecord.bind(credentials)
      let suspendedOnce = false
      let hitRead!: () => void
      let releaseRead!: () => void
      const atRead = new Promise<void>(resolve => { hitRead = resolve })
      const gate = new Promise<void>(resolve => { releaseRead = resolve })
      credentials.readRecord = async (key) => {
        const snapshot = await origRead(key)
        if (!suspendedOnce) {
          suspendedOnce = true
          hitRead()
          await gate
        }
        return snapshot
      }
      const pending = (async () => {
        for await (const _chunk of controller.adapter.stream({
          provider: 'chatgpt-siwc', model: 'model-a',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'independent call' }] }],
        })) {}
      })()
      await atRead
      if (mode === 'disable-background') {
        await otherStore.update(state => { state.allowBackground = false })
      } else {
        await otherStore.signOut()
      }
      releaseRead()
      await assert.rejects(pending, {
        code: mode === 'disable-background' ? 'SIWC_CONSENT_REQUIRED' : 'SIWC_CONNECTION_CHANGED',
      })
      assert.equal(postCount, 0)
    } finally {
      await controller.dispose()
      globalThis.fetch = originalFetch
    }
  }
})
