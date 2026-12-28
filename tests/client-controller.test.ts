import test from 'node:test'
import assert from 'node:assert/strict'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SiwcStatus } from '../src/api/types.js'
import { SiwcController, type RemoteFace } from '../src/client/controller.js'

const initial: SiwcStatus = {authenticated: true, activeAccountId: 'fixture-a', signingIn: false, planEnabled: true,
  availability: 'ready', accounts: [], models: [], allowBackground: true}
const value = <T>(result: T): RemoteResult<T> => ({ok: true, value: result})
function deferred<T = SiwcStatus>() {
  let resolve!: (value: RemoteResult<T>) => void
  const promise = new Promise<RemoteResult<T>>(finish => { resolve = finish })
  return {promise, resolve}
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test('each read publishes its result or error together with the end of its pending state', async t => {
  const controller = new SiwcController({
    async status() { return value(initial) },
    async refreshModels() { throw new Error('Fixture transport failure') },
  } as unknown as RemoteFace)
  t.after(() => controller.dispose())
  const snapshots: unknown[] = []
  controller.subscribe(() => {
    const {statusPending, modelsPending, status, modelsError} = controller.getSnapshot()
    snapshots.push([statusPending, modelsPending, status?.activeAccountId, modelsError])
  })
  await controller.run('status')
  await controller.run('refreshModels')
  assert.deepEqual(snapshots, [
    [true, undefined, undefined, undefined],
    [false, undefined, 'fixture-a', undefined],
    [false, true, 'fixture-a', undefined],
    [false, false, 'fixture-a', {zh: '连接 DSH 服务失败，请重试。', en: 'Could not connect to DSH. Try again.'}],
  ])
})

test('a delayed read cannot restore a previously active account after switching', async t => {
  const models = deferred()
  const statusRead = deferred()
  let reads = 0
  const controller = new SiwcController({
    status() { return ++reads === 1 ? Promise.resolve(value(initial)) : statusRead.promise },
    refreshModels() { return models.promise },
    async switchAccount() { return value({...initial, activeAccountId: 'fixture-b'}) },
  } as unknown as RemoteFace)
  t.after(() => controller.dispose())
  await controller.run('status')
  const readingModels = controller.run('refreshModels')
  const readingStatus = controller.run('status')
  await controller.run('switchAccount', 'fixture-b')
  models.resolve(value(initial))
  statusRead.resolve(value(initial))
  await Promise.all([readingModels, readingStatus])
  assert.equal(controller.getSnapshot().status?.activeAccountId, 'fixture-b')
})

test('concurrent reads of the same source share one remote request', async t => {
  const models = deferred()
  let calls = 0
  const controller = new SiwcController({
    async status() { return value(initial) },
    refreshModels() { calls++; return models.promise },
  } as unknown as RemoteFace)
  t.after(() => controller.dispose())
  await controller.run('status')
  const one = controller.run('refreshModels')
  const two = controller.run('refreshModels')
  await settle()
  assert.equal(calls, 1)
  models.resolve(value(initial))
  await Promise.all([one, two])
})

test('a status read preserves models refreshed while that read was in flight', async t => {
  const statusRead = deferred()
  const newModels = [{id: 'fixture-new', name: 'Fixture new', verified: true}]
  const contextWindowOverrides = [{modelId: 'missing', contextWindow: 2048}]
  let calls = 0
  const controller = new SiwcController({
    status() { return ++calls === 1 ? Promise.resolve(value(initial)) : statusRead.promise },
    async refreshModels() { return value({...initial, models: newModels, contextWindowOverrides}) },
  } as unknown as RemoteFace)
  t.after(() => controller.dispose())
  await controller.run('status')
  const readingStatus = controller.run('status')
  await controller.run('refreshModels')
  assert.deepEqual(controller.getSnapshot().status?.contextWindowOverrides, contextWindowOverrides)
  statusRead.resolve(value({...initial, contextWindowOverrides: []}))
  await readingStatus
  assert.deepEqual(controller.getSnapshot().status?.models, newModels)
  assert.deepEqual(controller.getSnapshot().status?.contextWindowOverrides, contextWindowOverrides)
})

test('read errors remain local and a failed mutation still rejects preceding read results', async t => {
  const pending = deferred()
  let reads = 0
  const controller = new SiwcController({
    async status() { return ++reads === 1 ? value(initial) : pending.promise },

    async refreshModels() { throw new Error('Fixture transport failure') },
    async setBackgroundAllowed() { return {ok: false, error: {message: 'Fixture mutation failure'}} },
  } as unknown as RemoteFace)
  t.after(() => controller.dispose())
  await controller.run('status')
  const reading = controller.run('status')
  await controller.run('refreshModels')
  assert.deepEqual(controller.getSnapshot().modelsError, {zh: '连接 DSH 服务失败，请重试。', en: 'Could not connect to DSH. Try again.'})
  assert.equal(controller.getSnapshot().error, undefined)
  await controller.run('setBackgroundAllowed', false)
  pending.resolve(value({...initial, allowBackground: false}))
  await reading
  assert.equal(controller.getSnapshot().status?.allowBackground, true)
  assert.deepEqual(controller.getSnapshot().error, {zh: '操作失败，请重试。', en: 'The operation failed. Try again.'})
})

test('external account changes reject the former account model reads', async t => {
  const models = deferred()
  const current = {...initial, activeAccountId: 'fixture-b', models: [{id: 'fixture-b-model', name: 'B model'}]}
  let calls = 0
  const controller = new SiwcController({
    async status() { return value(++calls === 1 ? initial : current) },
    refreshModels() { return models.promise },
  } as unknown as RemoteFace)
  t.after(() => controller.dispose())
  await controller.run('status')
  const readingModels = controller.run('refreshModels')
  await controller.run('status')
  models.resolve(value({...initial, models: [{id: 'fixture-a-model', name: 'A model'}]}))
  await readingModels
  assert.equal(controller.getSnapshot().status?.activeAccountId, 'fixture-b')
  assert.deepEqual(controller.getSnapshot().status?.models, current.models)
})

test('an external account status replaces all account fields even when old account reads just refreshed', async t => {
  const statusRead = deferred()
  const modelsB = [{id: 'fixture-b-model', name: 'B model'}]
  let calls = 0
  const controller = new SiwcController({
    status() { return ++calls === 1 ? Promise.resolve(value(initial)) : statusRead.promise },
    async refreshModels() { return value({...initial, models: [{id: 'fixture-a-model', name: 'A model'}]}) },
  } as unknown as RemoteFace)
  t.after(() => controller.dispose())
  await controller.run('status')
  const readingStatus = controller.run('status')
  await controller.run('refreshModels')
  statusRead.resolve(value({...initial, activeAccountId: 'fixture-b', models: modelsB}))
  await readingStatus
  assert.equal(controller.getSnapshot().status?.activeAccountId, 'fixture-b')
  assert.deepEqual(controller.getSnapshot().status?.models, modelsB)
})

test('legacy model refresh derives only explicit overrides and drops obsolete rows', async t => {
  const models = [{id: 'default', name: 'Default', contextWindow: 4096},
    {id: 'custom', name: 'Custom', contextWindowOverride: 8192}]
  const controller = new SiwcController({
    async status() { return value({...initial, contextWindowOverrides: [{modelId: 'missing', contextWindow: 1024}]}) },
    async refreshModels() { return value({...initial, models}) },
  } as unknown as RemoteFace)
  t.after(() => controller.dispose())
  await controller.run('status')
  await controller.run('refreshModels')
  assert.deepEqual(controller.getSnapshot().status?.contextWindowOverrides, [{modelId: 'custom', contextWindow: 8192}])
})
