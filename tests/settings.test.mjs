import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { buildSync } from 'esbuild'
import { createElement } from 'react'
import { act, create } from 'react-test-renderer'
import { settingsError } from '../src/client/errors.ts'

// Mount the plugin's slot with real React hooks, substituting only DSH services and controls.
const require = createRequire(import.meta.url)
const bundle = buildSync({entryPoints: ['src/client/index.tsx'], bundle: true, write: false,
  platform: 'node', packages: 'external', format: 'cjs', jsx: 'automatic'})

const module = {exports: {}}
vm.runInNewContext(bundle.outputFiles[0].text, {
  module, setTimeout, clearTimeout,
  require: name => name === '@deepseek-ai/dsh-client-ui-primitives'
    ? {
        Button: 'button', Input: 'dsh-input', Switch: 'switch', Tag: 'tag',
        IconEllipsisOutlineRegular: 'ellipsis-icon',
        Menu: ({anchor, open, children, items = [], ...props}) => createElement('dsh-menu', {...props, open}, anchor,
          open && items.map(item => createElement('button', {key: item.id, role: 'menuitem', disabled: item.disabled,
            onClick: () => props.onSelect(item.id)}, item.label)), open && children),
        Tooltip: 'tooltip', IconRefreshOutlineRegular: 'refresh-icon', IconLoadingOutlineRegular: 'loading-icon',
        IconCheckOutlineRegular: 'model-check',
        IconSettingsOutlineRegular: 'settings-icon',
        IconChevronDownOutlineRegular: 'model-chevron',
        IconContextInjectionOutlineRegular: 'context-icon',
        DisclosureRow: props => createElement('disclosure', props, props.title, props.open && props.children),
      } : require(name),
})

const signedOut = {authenticated: false, signingIn: false, planEnabled: false, availability: 'ready',
  accounts: [], models: [], allowBackground: true}
const ok = value => ({ok: true, value})

async function mount(t, status, remote = {}, active = 'zh', createNodeMock) {
  const listeners = new Set()
  const locale = {
    active,
    getSnapshot() { return {active: this.active} },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  let component, tree, reads = 0, slotReady = false
  const cleanups = []
  const ctx = {
    get: key => key === 'locale' && slotReady && active !== null ? locale : undefined,
    remote: {$mount() {}},
    'remote:chatgptSiwc': {async status() { reads++; return ok(status) }, ...remote},
    effect: setup => cleanups.push(setup()),
    inject: (_, setup) => setup(ctx),
    slots: {
      inject(_, setup) { slotReady = true; return setup() },
      register(_, render) { component = render },
    },
  }
  await module.exports.apply(ctx)
  const element = component()
  await act(async () => { tree = create(element, {createNodeMock}) })
  t.after(() => {
    act(() => tree.unmount())
    cleanups.forEach(fn => fn())
    assert.equal(listeners.size, 0)
  })
  const byType = type => tree.root.findAllByType(type)
  return {
    byType, controller: element.props.controller,
    async reopen() {
      act(() => tree.unmount())
      await act(async () => { tree = create(component(), {createNodeMock}) })
    },
    text: () => tree.root.findAll(node => typeof node.type === 'string')
      .flatMap(node => node.children.filter(child => typeof child === 'string')).join(' '),
    async change(language) {
      const before = reads
      await act(async () => { locale.active = language; listeners.forEach(fn => fn()) })
      assert.equal(reads, before, 'language changes should not reload settings')
    },
  }
}

test('signed-out settings follow the DSH locale without reloading or requiring a locale service', async t => {
  const ui = await mount(t, signedOut)
  const labels = view => [view.byType('div')[0].props['aria-label'], view.byType('section')[0].props['aria-label'],
    ...view.byType('button').map(button => button.props['aria-label'] ?? button.children[0])]
  const english = ['ChatGPT connection', 'Account', 'Refresh account', 'Continue with ChatGPT']
  assert.deepEqual(labels(ui), ['ChatGPT 连接', '账号', '刷新账号', '使用 ChatGPT 登录'])
  await ui.change('en')
  assert.deepEqual(labels(ui), english)
  await ui.change('zh-CN')
  assert.match(ui.text(), /使用 ChatGPT 登录/)
  await ui.change('fr')
  assert.deepEqual(labels(ui), english)
  assert.deepEqual(labels(await mount(t, signedOut, {}, null)), english)
})

const connected = {...signedOut, authenticated: true, planEnabled: true, activeAccountId: 'active-account',
  accounts: [
    {id: 'active-account', authenticated: true, planEnabled: true},
    {id: 'second-account', email: 'same@example.com', authenticated: true, planEnabled: true},
    {id: 'signed-out', email: 'same@example.com', authenticated: false, planEnabled: false},
  ],
  models: [{id: 'sample', name: 'Sample'}],
}
function includes(ui, ...strings) {
  for (const label of strings) assert.ok(ui.text().includes(label), `Missing ${label} in ${ui.text()}`)
}
function click(ui, label) {
  const button = ui.byType('button').find(node => node.children[0] === label || node.props['aria-label'] === label)
  assert.ok(button && !button.props.disabled, label)
  act(() => button.props.onClick())
}

function refreshButtons(ui) {
  return ui.byType('section').map(section => section.findAllByType('button')[0])
}

test('each heading has a compact native refresh target with a specific tooltip and accessible label', async t => {
  const ui = await mount(t, connected)
  const check = labels => {
    assert.deepEqual(refreshButtons(ui).map(button => button.props['aria-label']), labels)
    for (const button of refreshButtons(ui)) {
      assert.equal(button.parent.type, 'tooltip')
      assert.equal(button.parent.props.label, button.props['aria-label'])
      assert.equal(button.props.variant, 'ghost')
      assert.equal(button.props.size, 'sm')
      assert.equal(button.findByType('refresh-icon').props.size, 16)
      assert.match(button.props.className, /siwc-icon-action/)
    }
  }
  check(['刷新账号', '刷新模型'])
  await ui.change('en')
  check(['Refresh account', 'Refresh models'])
})

function accountMenus(ui) {
  return ui.byType('li').flatMap(row => row.findAllByType('dsh-menu'))
}

function openAccount(ui, index = 0) {
  const menu = accountMenus(ui)[index]
  assert.ok(menu?.props.portal && menu.props.align === 'end')
  const button = menu.findByType('button')
  assert.match(button.props.className, /siwc-icon-action/)
  assert.equal(button.props['aria-haspopup'], 'menu')
  assert.equal(button.props['aria-expanded'], false)
  assert.equal(button.props.disabled, false)
  assert.equal(button.findByType('ellipsis-icon').props.size, 16)
  act(() => button.props.onClick())
  assert.equal(menu.props.open, true)
  return menu.findAllByProps({role: 'menuitem'}).map(item => item.children[0])
}

test('account menus expose only applicable actions and require explicit confirmation to sign out', async t => {
  const writes = []
  const status = {...connected, accounts: [...connected.accounts, {id: 'limited', authenticated: true, planEnabled: false}]}
  const ui = await mount(t, status, {
    async removeAccount(id) { writes.push(['remove', id]); return ok(status) },
    async reauthorizeAccount(id) { writes.push(['login', id]); return ok(status) },
  })
  includes(ui, '账号 active-a', '当前使用', '切换', '需要登录', '添加账号', 'same@example.com', 'second-a', 'signed-o')
  assert.equal(ui.byType('tag').find(node => node.children[0] === '需要登录')?.props.tone, 'warning')
  assert.doesNotMatch(ui.text(), /重新连接|退出登录|重新登录/)
  assert.equal(accountMenus(ui).length, 4)
  const labels = () => accountMenus(ui).map(menu => menu.findAllByType('button')[0].props['aria-label'])
  assert.equal(new Set(labels()).size, 4)
  assert.match(labels()[1], /账号操作.*same@example.com.*second-a/)
  assert.deepEqual(openAccount(ui), ['重新连接', '退出登录'])
  click(ui, '退出登录')
  assert.equal(accountMenus(ui)[0].props.open, false)
  const group = () => ui.byType('div').find(node => node.props.role === 'group')
  assert.equal(group().props['aria-label'], '确认退出登录')
  includes(ui, '要在这台设备上退出此账号吗？', '取消')
  await ui.change('en')
  assert.match(labels()[1], /Account actions.*same@example.com.*second-a/)
  assert.equal(group().props['aria-label'], 'Confirm sign-out')
  includes(ui, 'Account active-a', 'Active', 'Switch', 'Sign out', 'Sign-in required',
    'Add account', 'Remove this sign-in from this device?', 'Cancel')
  click(ui, 'Cancel')
  assert.ok(!ui.text().includes('Remove this sign-in'))
  assert.deepEqual(writes, [])
  assert.deepEqual(openAccount(ui, 1), ['Sign out'])
  click(ui, 'Sign out')
  assert.deepEqual(writes, [])
  await act(async () => click(ui, 'Sign out'))
  assert.deepEqual(openAccount(ui, 2), ['Sign in again'])
  await act(async () => click(ui, 'Sign in again'))
  assert.deepEqual(openAccount(ui, 3), ['Reconnect', 'Sign out'])
  await act(async () => click(ui, 'Reconnect'))
  assert.deepEqual(writes, [['remove', 'second-account'], ['login', 'signed-out'], ['login', 'limited']])
})

test('Tab leaves account menus via the trigger without performing the focused action', async t => {
  let focused
  const ui = await mount(t, connected, {}, 'en', ({props}) => ({focus() { focused = props['aria-label'] }}))
  for (const shiftKey of [true, false]) {
    openAccount(ui)
    const menu = accountMenus(ui)[0]
    const wrapper = ui.byType('div').find(node => node.props.className === 'siwc-account-actions')
    let stopped = false
    let prevented = false
    act(() => wrapper.props.onKeyDown({key: 'Tab', shiftKey,
      preventDefault() { prevented = true }, stopPropagation() { stopped = true }}))
    assert.ok(prevented && stopped && !menu.props.open)
    assert.equal(focused, menu.findByType('button').props['aria-label'])
    assert.ok(!ui.text().includes('Remove this sign-in'))
  }
})

test('sign-in progress, selected account and missing plan access use the current language', async t => {
  const ui = await mount(t, {...connected, activeAccountId: 'signed-out', signingIn: true, authenticated: false, planEnabled: false})
  includes(ui, '已选择', '请在浏览器中继续登录。', '取消')
  assert.ok(accountMenus(ui).every(menu => menu.findByType('button').props.disabled))
  const progress = ui.byType('span').find(node => node.props.role === 'status')
  assert.deepEqual(progress.parent.findAllByType('button').map(node => node.children[0]), ['取消'])
  await ui.change('en')
  includes(ui, 'Selected', 'Continue in your browser.', 'Cancel')
  const limited = await mount(t, {...connected, planEnabled: false})
  includes(limited, '请重新连接，授权使用 ChatGPT 订阅。')
  await limited.change('en')
  includes(limited, 'Reconnect to grant access to your ChatGPT plan.')
})

test('a signed-out mount loads an empty catalog once after login and again on account change', async t => {
  let status = signedOut
  const loads = []
  const ui = await mount(t, signedOut, {
    async status() { return ok(status) },
    async addAccount() { return ok({...signedOut, signingIn: true}) },
    async switchAccount(activeAccountId) {
      status = {...connected, activeAccountId, models: []}
      return ok(status)
    },
    async refreshModels() {
      loads.push(status.activeAccountId)
      status = {...status, models: [{id: 'example', name: status.activeAccountId}]}
      return ok(status)
    },
  })
  await act(async () => click(ui, '使用 ChatGPT 登录'))
  const poll = () => act(async () => ui.controller.run('status'))
  status = {...connected, models: [], signingIn: true}
  await poll()
  assert.deepEqual(loads, [], 'do not race the host sign-in refresh')
  status = {...status, signingIn: false}
  await poll()
  assert.deepEqual(loads, ['active-account'])
  includes(ui, '已加载 1 个模型')
  await act(async () => click(ui, '切换'))
  await poll()
  assert.deepEqual(loads, ['active-account', 'second-account'])
  toggle(ui, '上下文窗口')
  assert.equal(modelTrigger(ui).findByType('span').children[0], 'second-account')
})

test('reopening waits for fresh account status before loading and keeps the empty hint out of pending reads', async t => {
  let waiting = false, loads = 0
  const account = Promise.withResolvers()
  const models = Promise.withResolvers()
  const ui = await mount(t, connected, {
    async status() { return waiting ? account.promise : ok(connected) },
    async refreshModels() { loads++; return models.promise },
  })
  assert.equal(loads, 0)
  waiting = true
  await ui.reopen()
  includes(ui, '已加载 1 个模型')
  await act(async () => account.resolve(ok({...connected, models: []})))
  assert.equal(loads, 1)
  assert.ok(!ui.text().includes('请刷新列表'))
  includes(ui, '正在刷新模型…')
  await ui.change('en')
  includes(ui, 'Refreshing models…')
  await act(async () => models.resolve(ok(connected)))
  includes(ui, '1 model loaded')
  assert.equal(loads, 1)
})

test('a stale model read cannot block another account or leak a late error into it', async t => {
  const first = Promise.withResolvers()
  const empty = {...connected, models: []}
  let status = empty
  const calls = []
  const ui = await mount(t, empty, {
    async status() { return ok(status) },
    async refreshModels() {
      calls.push(status.activeAccountId)
      if (calls.length === 1) return first.promise
      return ok({...status, models: [{id: 'b', name: 'Second'}]})
    },
  })
  status = {...empty, activeAccountId: 'second-account'}
  await act(async () => click(ui, '刷新账号'))
  assert.deepEqual(calls, ['active-account', 'second-account'])
  includes(ui, '已加载 1 个模型')
  await act(async () => first.resolve(failure('ChatGPT 模型目录格式错误。')))
  assert.equal(ui.controller.getSnapshot().modelsError, undefined)
  toggle(ui, '上下文窗口')
  assert.equal(modelTrigger(ui).findByType('span').children[0], 'Second')
})

test('empty or failed model reads stop until a manual retry, even across a pending remount', async t => {
  const first = Promise.withResolvers()
  const empty = {...connected, models: []}
  let calls = 0
  const ui = await mount(t, empty, {async refreshModels() {
    calls++
    if (calls === 1) return first.promise
    if (calls === 2) throw new Error('offline')
    return ok(calls === 3 ? connected : empty)
  }})
  await ui.reopen()
  await act(async () => first.resolve(ok(empty)))
  await act(async () => click(ui, '刷新账号'))
  includes(ui, '暂无可用模型，请刷新列表。')
  assert.equal(calls, 1)
  const retry = () => act(async () => click(ui, '刷新模型'))
  await retry()
  includes(ui, '连接 DSH 服务失败，请重试。')
  assert.equal(calls, 2)
  await retry()
  includes(ui, '已加载 1 个模型')
  await retry()
  includes(ui, '暂无可用模型，请刷新列表。')
  assert.equal(calls, 4, 'an explicit refresh returning zero models must not auto-refresh again')
})

test('empty or failed catalogs get one fresh attempt per login, switch and settings visit', async t => {
  const empty = {...connected, models: []}
  const failed = {...empty, availability: 'unavailable', error: 'ChatGPT 模型目录格式错误。'}
  let current = signedOut
  const calls = []
  const ui = await mount(t, signedOut, {
    async status() { return ok(current) },
    async addAccount() { current = failed; return ok(current) },
    async switchAccount(activeAccountId) { current = {...empty, activeAccountId}; return ok(current) },
    async refreshModels() {
      calls.push(current.activeAccountId)
      if (calls.length === 2) current = empty
      if (calls.length === 3) current = connected
      return ok(current)
    },
  })
  await act(async () => click(ui, '使用 ChatGPT 登录'))
  includes(ui, '暂无可用模型，请刷新列表。')
  await act(async () => click(ui, '刷新账号'))
  assert.equal(calls.length, 1, 'a failed attempt is not a retry loop')
  await ui.reopen()
  includes(ui, '暂无可用模型，请刷新列表。')
  assert.equal(calls.length, 2)
  await ui.reopen()
  includes(ui, '已加载 1 个模型')
  await ui.reopen()
  assert.equal(calls.length, 3, 'a populated catalog does not need a refresh')
  await act(async () => click(ui, '切换'))
  await act(async () => click(ui, '刷新账号'))
  assert.deepEqual(calls, ['active-account', 'active-account', 'active-account', 'second-account'])
})

test('a cached empty account never starts a refresh before fresh status confirms access', async t => {
  let status = {...connected, models: []}
  let calls = 0
  const ui = await mount(t, status, {
    async status() { return ok(status) },
    async refreshModels() { calls++; return ok(status) },
  })
  assert.equal(calls, 1)
  status = {...status, planEnabled: false}
  await ui.reopen()
  includes(ui, '请重新连接，授权使用 ChatGPT 订阅。')
  assert.equal(calls, 1)
  status = {...connected, models: []}
  await act(async () => click(ui, '刷新账号'))
  assert.equal(calls, 2, 'restoring access to the same account enables a fresh attempt')
})

test('a switch does not wait for an obsolete account status read', async t => {
  let slow = false
  const old = Promise.withResolvers()
  const next = {...connected, activeAccountId: 'second-account'}
  const ui = await mount(t, connected, {
    async status() { return slow ? old.promise : ok(connected) },
    async switchAccount() { return ok({...next, models: []}) },
    async refreshModels() { return ok(next) },
  })
  slow = true
  await act(async () => click(ui, '刷新账号'))
  await act(async () => click(ui, '切换'))
  assert.equal(ui.controller.getSnapshot().status.models.length, 1)
  await act(async () => old.resolve(ok(connected)))
  assert.equal(ui.controller.getSnapshot().status.activeAccountId, 'second-account')
})

test('mount confirms the active account even when startup status is still in flight', async t => {
  const startup = Promise.withResolvers()
  const current = {...connected, activeAccountId: 'second-account'}
  let reads = 0
  const ui = await mount(t, signedOut, {
    async status() { return ++reads === 1 ? startup.promise : ok(current) },
  })
  await act(async () => startup.resolve(ok(connected)))
  assert.equal(ui.controller.getSnapshot().status.activeAccountId, 'second-account')
  assert.equal(reads, 2)
})

test('a background preference write and the first catalog read survive either completion order', async t => {
  for (const writeFirst of [true, false]) {
    const models = Promise.withResolvers()
    const write = Promise.withResolvers()
    const empty = {...connected, models: []}
    let calls = 0
    const ui = await mount(t, empty, {
      async refreshModels() { calls++; return models.promise },
      async setBackgroundAllowed() { return write.promise },
    })
    toggle(ui, '高级设置')
    const control = ui.byType('switch')[0]
    assert.equal(control.props.disabled, false)
    await act(async () => { control.props.onChange(false) })
    const finishWrite = () => act(async () => write.resolve(ok({...empty, allowBackground: false})))
    const finishRead = () => act(async () => models.resolve(ok(connected)))
    if (writeFirst) await finishWrite()
    await finishRead()
    if (!writeFirst) await finishWrite()
    assert.equal(ui.byType('switch')[0].props.checked, false)
    assert.equal(ui.controller.getSnapshot().status.models[0]?.id, 'sample')
    assert.equal(calls, 1)
  }
})

test('removing another account does not discard the active account’s first model read', async t => {
  const models = Promise.withResolvers()
  const empty = {...connected, models: []}
  const ui = await mount(t, empty, {
    async refreshModels() { return models.promise },
    async removeAccount(id) { return ok({...empty, accounts: empty.accounts.filter(account => account.id !== id)}) },
  })
  openAccount(ui, 1)
  click(ui, '退出登录')
  await act(async () => click(ui, '退出登录'))
  await act(async () => models.resolve(ok(connected)))
  assert.equal(accountMenus(ui).length, 2)
  assert.equal(ui.controller.getSnapshot().status.models[0]?.id, 'sample')
})

test('loading and refreshing messages change while reads are pending', async t => {
  const pending = () => new Promise(() => {})
  const loading = await mount(t, signedOut, {status: pending})
  includes(loading, '正在检查连接…')
  await loading.change('en')
  includes(loading, 'Checking connection…')
  const ui = await mount(t, connected, {refreshModels: pending})
  let refresh
  act(() => { refresh = ui.controller.run('status') })
  assert.equal(refreshButtons(ui)[0].props['aria-label'], '正在刷新账号…')
  toggle(ui, '上下文窗口')
  openModels(ui)
  click(ui, '刷新模型')
  assert.equal(modelSelect(ui).disabled, true)
  assert.equal(modelSelect(ui)['aria-expanded'], false)
  assert.equal(ui.byType('loading-icon').length, 2)
  assert.ok(refreshButtons(ui).every(button => button.props.disabled && button.props['aria-busy']))
  await act(async () => refresh)
  await ui.change('en')
  assert.deepEqual(refreshButtons(ui).map(button => button.props['aria-label']), ['Refresh account', 'Refreshing models…'])
  assert.equal(ui.byType('loading-icon').length, 1)
})

function toggle(ui, title) {
  const row = ui.byType('disclosure').find(node => node.props.title === title)
  assert.ok(row?.props.expandable && row.props.expandOnRowClick, title)
  act(() => row.props.onToggle())
}

function modelTrigger(ui) {
  return ui.byType('button').find(node => node.props.id === 'dsh-siwc-model')
}

function modelSelect(ui) {
  const trigger = modelTrigger(ui)
  assert.equal(trigger?.props['aria-haspopup'], 'menu')
  assert.equal(trigger.props.type, 'button')
  return trigger.props
}

function modelMenus(ui) {
  return ui.byType('dsh-menu').filter(menu => menu.props.className === 'siwc-model-field')
}

function openModels(ui) {
  const trigger = modelSelect(ui)
  assert.equal(trigger['aria-expanded'], false)
  assert.equal(trigger.disabled, false)
  act(() => trigger.onClick())
  assert.equal(modelSelect(ui)['aria-expanded'], true)
  const menu = modelMenus(ui)[0]
  assert.ok(menu.props.portal && !menu.props.autoFocus)
  return menu.findAllByProps({role: 'menuitemradio'}).map(node => node.props)
}

function modelButtons() {
  const doc = {body: {}, activeElement: null}
  const buttons = new Map()
  const revealed = []
  function createNodeMock({props}) {
    if (props.role !== 'menuitemradio') return null
    const id = props.value
    if (!buttons.has(id)) {
      const button = {
        value: id, ownerDocument: doc,
        focus() { doc.activeElement = this },
        scrollIntoView() { revealed.push(id) },
      }
      buttons.set(id, button)
      if (props.autoFocus) button.focus()
    }
    return buttons.get(id)
  }
  return {doc, buttons, revealed, createNodeMock}
}

test('account status replacing the focused option returns focus to the selected model without committing', async t => {
  const [first] = connected.models
  const other = {id: 'other', name: 'Other', contextWindowOverride: 8192}
  const status = {...connected, models: [first, other]}
  const {doc, createNodeMock} = modelButtons()
  let reply
  const ui = await mount(t, status, {status: () => reply ?? ok(status)}, 'zh', element => {
    // Removing the old button during reconciliation leaves browser focus on body.
    if (element.props.value === 'replacement') doc.activeElement = doc.body
    return createNodeMock(element)
  })
  toggle(ui, '上下文窗口')
  const [, second] = openModels(ui)
  act(() => second.onClick())
  const input = () => ui.byType('dsh-input')[0].props
  act(() => input().onChange({target: {value: '12879'}}))
  let refresh, resolve
  reply = new Promise(done => { resolve = done })
  act(() => { refresh = ui.controller.run('status') })
  const [, selected] = openModels(ui)
  assert.equal(doc.activeElement?.value, other.id)
  act(() => selected.onKeyDown({key: 'ArrowUp', nativeEvent: {}, preventDefault() {}, stopPropagation() {}}))
  assert.equal(doc.activeElement?.value, first.id)
  await act(async () => {
    resolve(ok({...status, models: [{id: 'replacement', name: 'New'}, other]}))
    await refresh
  })
  assert.equal(doc.activeElement?.value, other.id)
  assert.equal(modelSelect(ui)['aria-expanded'], true)
  assert.equal(modelSelect(ui).value, other.id)
  assert.equal(input().value, '12879')
})

test('account status keeps a reordered focused model visible without taking focus from outside', async t => {
  const [first] = connected.models
  const other = {id: 'other', name: 'Other'}
  const status = {...connected, models: [first, other]}
  const {doc, buttons, revealed, createNodeMock} = modelButtons()
  const ui = await mount(t, status, {}, 'zh', createNodeMock)
  toggle(ui, '上下文窗口')
  openModels(ui)
  buttons.get(other.id).focus()
  await act(async () => { await ui.controller.run('status') })
  assert.equal(doc.activeElement?.value, other.id)
  assert.deepEqual(revealed, [])
  status.models = [first, {id: 'new', name: 'New'}, other]
  await act(async () => { await ui.controller.run('status') })
  assert.deepEqual(revealed, [other.id])
  assert.equal(doc.activeElement?.value, other.id)
  assert.equal(modelSelect(ui).value, first.id)
  doc.activeElement = {value: 'outside'}
  status.models = [{id: 'replacement', name: 'New'}]
  await act(async () => { await ui.controller.run('status') })
  assert.equal(doc.activeElement?.value, 'outside')
  assert.deepEqual(revealed, [other.id])
})

test('model menu cancels without changing the draft, including Tab from a different row', async t => {
  const models = [...connected.models, {id: 'other', name: 'Other'}]
  const {doc, createNodeMock} = modelButtons()
  const ui = await mount(t, {...connected, models}, {}, 'zh', createNodeMock)
  toggle(ui, '上下文窗口')
  const input = () => ui.byType('dsh-input')[0].props
  act(() => input().onChange({target: {value: '12345'}}))
  for (const shiftKey of [true, false]) {
    const rows = openModels(ui)
    assert.deepEqual(rows.map(row => [row.type, row.tabIndex, row['aria-checked']]),
      [['button', -1, true], ['button', -1, false]])
    assert.equal(doc.activeElement?.value, 'sample')
    assert.deepEqual(ui.byType('model-check').map(node => node.props.size), [14])
    let stopped = false
    act(() => rows[1].onKeyDown({key: 'Tab', shiftKey, nativeEvent: {}, stopPropagation() { stopped = true }}))
    assert.ok(stopped)
    assert.equal(modelSelect(ui)['aria-expanded'], false)
    assert.equal(modelSelect(ui).value, 'sample')
    assert.equal(input().value, '12345')
  }
  openModels(ui)
  await ui.change('en')
  assert.equal(ui.byType('div').find(node => node.props.role === 'group').props['aria-label'], 'Model')
  act(() => modelMenus(ui)[0].props.onClose())
  const [current] = openModels(ui)
  act(() => current.onClick())
  assert.equal(modelSelect(ui)['aria-expanded'], false)
  assert.equal(input().value, '12345')
  openModels(ui)
  toggle(ui, 'Context window')
  toggle(ui, 'Context window')
  assert.equal(modelSelect(ui)['aria-expanded'], false)
  assert.equal(input().value, '12345')
})

test('model selection and its draft survive collapse and locale changes but reset on account switch', async t => {
  const models = [...connected.models, {id: 'other', name: 'Other', contextWindowOverride: 8192}]
  const ui = await mount(t, {...connected, models}, {
    async switchAccount(activeAccountId) { return ok({...connected, models, activeAccountId}) },
  })
  toggle(ui, '上下文窗口')
  const input = () => ui.byType('dsh-input')[0].props
  const label = () => ui.byType('label').find(node => node.props.htmlFor === modelSelect(ui).id)?.children[0]
  assert.equal(modelSelect(ui).value, 'sample')
  assert.equal(ui.byType('div')[0].props.lang, 'zh')
  assert.equal(label(), '模型')
  assert.deepEqual(ui.byType('model-chevron').map(icon => icon.props.size), [16])
  assert.equal(modelSelect(ui)['aria-label'], '模型: Sample')
  const rows = openModels(ui)
  assert.deepEqual(rows.map(row => [row.value, row['aria-label']]), [['sample', 'Sample'], ['other', 'Other']])
  act(() => rows[1].onClick())
  assert.equal(input().value, '8192')
  act(() => input().onChange({target: {value: '1234'}}))
  toggle(ui, '上下文窗口')
  assert.equal(modelMenus(ui).length, 0)
  assert.equal(ui.byType('model-chevron').length, 0)
  await ui.change('en')
  toggle(ui, 'Context window')
  assert.equal(ui.byType('div')[0].props.lang, 'en')
  assert.equal(label(), 'Model')
  assert.equal(modelSelect(ui)['aria-label'], 'Model: Other')
  assert.equal(modelSelect(ui).value, 'other')
  assert.equal(input().value, '1234')
  await act(async () => click(ui, 'Switch'))
  assert.equal(modelMenus(ui).length, 0)
  toggle(ui, 'Context window')
  assert.equal(modelSelect(ui).value, 'sample')
  assert.equal(input().value, '')
})

test('advanced permissions only change on explicit switch and lock the editor during a write', async t => {
  let finish
  const writes = []
  const ui = await mount(t, connected, {
    setBackgroundAllowed(allowed) {
      writes.push(allowed)
      return new Promise(resolve => { finish = () => resolve(ok({...connected, allowBackground: allowed})) })
    },
  })
  assert.equal(ui.byType('switch').length, 0)
  toggle(ui, '高级设置')
  toggle(ui, '上下文窗口')
  assert.deepEqual(writes, [])
  act(() => ui.byType('dsh-input')[0].props.onChange({target: {value: '4567'}}))
  openModels(ui)
  act(() => ui.byType('switch')[0].props.onChange(false))
  assert.equal(modelSelect(ui)['aria-expanded'], false)
  assert.equal(modelSelect(ui).disabled, true)
  assert.equal(ui.byType('dsh-input')[0].props.disabled, true)
  assert.equal(ui.byType('switch')[0].props.disabled, true)
  toggle(ui, '高级设置')
  await act(async () => finish())
  toggle(ui, '高级设置')
  assert.equal(modelSelect(ui).disabled, false)
  assert.equal(modelSelect(ui)['aria-expanded'], false)
  assert.equal(ui.byType('dsh-input')[0].props.value, '4567')
  assert.equal(ui.byType('switch')[0].props.checked, false)
  assert.deepEqual(writes, [false])
})

test('models, availability and advanced switch labels follow DSH without changing model names', async t => {
  const ui = await mount(t, {...connected, availability: 'usage-limited'})
  toggle(ui, '上下文窗口')
  toggle(ui, '高级设置')
  const labels = () => [ui.byType('section')[1].props['aria-label'], ui.byType('label')[0].children[0],
    ui.byType('switch')[0].props.label, modelTrigger(ui).findByType('span').children[0]]
  assert.deepEqual(labels(), ['模型', '模型', '允许使用 ChatGPT 订阅在对话外发起请求', 'Sample'])
  includes(ui, '已加载 1 个模型', '订阅用量已达上限，详情请查看 ChatGPT。', '上下文窗口',
    '高级设置', '允许在对话外发起请求', '例如，自动审查工具调用。')
  await ui.change('en')
  assert.deepEqual(labels(), ['Models', 'Model', 'Allow independent requests with your ChatGPT plan', 'Sample'])
  includes(ui, '1 model loaded', 'Plan limit reached. Check ChatGPT for details.',
    'Context window', 'Advanced', 'Allow requests outside conversations', 'For example, automatic tool reviews.')
  const empty = {...connected, models: [], availability: 'unavailable'}
  const offline = await mount(t, empty, {refreshModels: async () => ok(empty)})
  assert.deepEqual(offline.byType('disclosure').map(row => row.props.title), ['高级设置'])
  includes(offline, '暂无可用模型，请刷新列表。', '连接不可用，请刷新模型后重试。')
  await offline.change('en')
  includes(offline, 'No models available. Try refreshing the list.', 'Connection unavailable. Refresh models to retry.')
})

test('context details and validation switch without losing the model, draft or save/reset payloads', async t => {
  const status = {...connected, models: [...connected.models,
    {id: 'other', name: 'Other', contextWindow: 8192, contextWindowOverride: 8192,
      defaultContextWindow: 4096, maxContextWindow: 16384}]}
  const writes = []
  const ui = await mount(t, status, {async setContextWindow(value) {
    writes.push({...value})
    const models = status.models.map(model => model.id === value.modelId
      ? {...model, contextWindowOverride: value.contextWindow ?? undefined} : model)
    return ok({...status, models})
  }})
  toggle(ui, '上下文窗口')
  const input = () => ui.byType('dsh-input')[0]?.props
  const actions = ui.byType('div').find(node => node.props.className === 'siwc-edit-actions')
  assert.deepEqual(actions.children.map(button => [button.children[0], button.props.variant]),
    [['保存', 'outline'], ['重置', 'outline']])
  assert.equal(input()?.id, 'dsh-siwc-context-window')
  assert.equal(input().type, 'text')
  assert.equal(input().inputMode, 'numeric')
  assert.equal(input()['aria-describedby'], 'dsh-siwc-context-details')
  const type = value => act(() => input().onChange({target: {value}}))
  assert.equal(input().placeholder, '服务器默认值')
  includes(ui, '上下文窗口（Token）', '保存', '重置', '当前：未知 · 默认：未知 · 上限：未知',
    '用于后续请求和自动压缩，实际上限由服务器决定。')
  await ui.change('en')
  assert.equal(input().placeholder, 'Server default')
  includes(ui, 'Context window (tokens)', 'Save', 'Reset', 'Current: Unknown · Default: Unknown · Max: Unknown',
    'Applies to future requests and automatic compaction. The server determines the actual limit.')
  const other = openModels(ui)[1]
  act(() => other.onClick())
  assert.equal(input().placeholder, '4096')
  includes(ui, 'Current: 8,192 · Default: 4,096 · Max: 16,384')
  type('16385')
  includes(ui, 'Enter at most 16,384 tokens.')
  const alert = ui.byType('p').find(node => node.props.role === 'alert')
  assert.ok(alert.props.id && input()['aria-describedby'].split(' ').includes(alert.props.id))
  toggle(ui, 'Context window')
  assert.equal(modelMenus(ui).length, 0)
  await ui.change('zh')
  toggle(ui, '上下文窗口')
  assert.equal(input().value, '16385')
  assert.equal(input()['aria-invalid'], true)
  assert.equal(modelSelect(ui).value, 'other')
  includes(ui, '当前：8,192 · 默认：4,096 · 上限：16,384', '最多可设为 16,384 个 Token。')
  for (const invalid of ['0', '1.5', '-1', '9007199254740992']) {
    type(invalid)
    includes(ui, '请输入正整数。')
    assert.equal(ui.byType('button').find(b => b.children[0] === '保存').props.disabled, true)
  }
  await ui.change('en')
  includes(ui, 'Enter a positive whole number.')
  type('16384')
  assert.equal(input()['aria-invalid'], false)
  await act(async () => click(ui, 'Save'))
  assert.equal(input().value, '16384')
  assert.equal(ui.byType('button').find(button => button.children[0] === 'Save').props.disabled, true)
  await ui.change('zh')
  await act(async () => click(ui, '重置'))
  assert.equal(input().value, '')
  assert.equal(input().placeholder, '4096')
  assert.equal(ui.byType('button').find(button => button.children[0] === '重置').props.disabled, true)
  assert.deepEqual(writes, [16384, null].map(contextWindow => ({accountId: 'active-account', modelId: 'other', contextWindow})))
})

const custom = {...connected,
  models: [...connected.models, {id: 'other', name: 'Other model', contextWindow: 8192, contextWindowOverride: 8192, defaultContextWindow: 4096}],
  contextWindowOverrides: [{modelId: 'other', contextWindow: 8192}, {modelId: 'missing', contextWindow: 131072}],
}

test('the collapsed model summary counts saved windows independently of the catalog and omits zero', async t => {
  const ui = await mount(t, custom, {async refreshModels() { return ok(connected) }})
  includes(ui, '已加载 2 个模型 · 已自定义 2 个上下文窗口')
  await ui.change('en')
  includes(ui, '2 models loaded · 2 custom context windows')
  await act(async () => click(ui, 'Refresh models'))
  includes(ui, '1 model loaded')
  assert.ok(!ui.text().includes('custom context window'))
  const single = await mount(t, {...custom, contextWindowOverrides: custom.contextWindowOverrides.slice(1)}, {}, 'en')
  includes(single, '2 models loaded · 1 custom context window')
})

function overrideRows(ui) {
  return ui.byType('ul').find(node => node.props.className === 'siwc-overrides')?.findAllByType('li') ?? []
}

test('saved rows show formatted values and select a model without losing other drafts or following a reordered catalog', async t => {
  const ui = await mount(t, custom, {async refreshModels() { return ok({...custom, models: [...custom.models].reverse()}) }})
  toggle(ui, '上下文窗口')
  includes(ui, '已自定义（2）', 'Other model', '8,192', 'missing', '不可用', '131,072')
  assert.equal(overrideRows(ui).length, 2)
  const input = () => ui.byType('dsh-input')[0].props
  act(() => input().onChange({target: {value: '54321'}}))
  await act(async () => click(ui, '刷新模型'))
  assert.equal(modelSelect(ui).value, 'sample')
  assert.equal(input().value, '54321')
  const selectOther = () => act(() => overrideRows(ui)[0].findByProps({className: 'siwc-override'}).props.onClick())
  selectOther()
  assert.equal(modelSelect(ui).value, 'other')
  assert.equal(input().value, '8192')
  act(() => input().onChange({target: {value: '9876'}}))
  await ui.change('en')
  includes(ui, 'Customized (2)', 'Unavailable')
  const sample = openModels(ui).find(row => row.value === 'sample')
  act(() => sample.onClick())
  assert.equal(input().value, '54321')
  selectOther()
  assert.equal(input().value, '9876')
})

test('trailing resets retain symmetric ghost hit targets without widening the editor buttons', async t => {
  const ui = await mount(t, custom, {}, 'en')
  toggle(ui, 'Context window')
  const css = ui.byType('style')[0].children[0]
  const rule = css.match(/\.siwc-settings \.siwc-text-action\s*\{([^}]+)\}/)?.[1] ?? ''
  const inset = rule.match(/padding-inline:\s*([1-9]\d*px);/)?.[1]
  assert.ok(inset && rule.includes(`margin-inline-end: -${inset};`))
  assert.match(rule, /justify-content:\s*center;/)
  // The grid auto track excludes the negative end margin. A percentage cap would halve both insets.
  assert.match(css, /\.siwc-overrides \.siwc-text-action\s*\{\s*max-width: none;/)
  assert.match(css, /\.siwc-settings \.siwc-override\s*\{[^}]*border-radius: var\(--dsw-radius-lg, 16px\);/)
  const actions = ui.byType('button').filter(button => button.props.className?.includes('siwc-text-action'))
  assert.deepEqual(actions.map(button => [button.children[0], button.props.variant]), [['Reset all', 'ghost'], ['Reset', 'ghost'], ['Reset', 'ghost']])
  assert.match(css, /\.siwc-icon-action\s*\{\s*width: (\d+px); height: \1; padding: 0;/)
})

test('a signed-in account can clear stored overrides without granting catalog access again', async t => {
  const status = {...custom, planEnabled: false, models: []}
  const calls = []
  const ui = await mount(t, status, {
    async refreshModels() { calls.push('refresh'); return ok(status) },
    async clearContextWindows(setting) { calls.push({...setting}); return ok({...status, contextWindowOverrides: []}) },
  }, 'en')
  toggle(ui, 'Context window')
  includes(ui, 'Customized (2)', 'missing', 'Reset all')
  assert.equal(ui.byType('dsh-input').length, 0)
  click(ui, 'Reset all')
  await act(async () => click(ui, 'Confirm reset'))
  assert.deepEqual(calls, [{accountId: status.activeAccountId, expected: status.contextWindowOverrides}])
  assert.equal(overrideRows(ui).length, 0)
})

test('an empty catalog still shows missing IDs with independent reset controls', async t => {
  const status = {...custom, models: []}
  const writes = []
  const ui = await mount(t, status, {
    async refreshModels() { return ok(status) },
    async setContextWindow(value) {
      writes.push({...value})
      return ok({...status, contextWindowOverrides: [status.contextWindowOverrides[0]]})
    },
  }, 'en')
  toggle(ui, 'Context window')
  assert.equal(ui.byType('dsh-input').length, 0)
  assert.equal(Boolean(modelTrigger(ui)), false)
  includes(ui, 'Customized (2)', 'other', 'missing', 'Unavailable', '131,072')
  const reset = () => overrideRows(ui)[1].findByType('button')
  assert.equal(reset().props['aria-label'], 'Reset missing')
  await ui.change('zh')
  assert.equal(reset().props['aria-label'], '重置 missing')
  await act(async () => reset().props.onClick())
  assert.deepEqual(writes, [{accountId: 'active-account', modelId: 'missing', contextWindow: null}])
  assert.equal(overrideRows(ui).length, 1)
  includes(ui, '已自定义（1）', 'other', '8,192')
})

const failure = message => ({ok: false, error: {code: 'gateway/internal', message}})

test('every saved row resets independently without selecting it or clearing unrelated edits', async t => {
  const writes = []
  const ui = await mount(t, custom, {
    async setContextWindow(setting) {
      writes.push({...setting})
      return ok({...custom, models: [custom.models[0], {...custom.models[1], contextWindowOverride: undefined}],
        contextWindowOverrides: custom.contextWindowOverrides.slice(1)})
    },
  })
  toggle(ui, '上下文窗口')
  const resets = () => overrideRows(ui).map(row => row.findAllByType('button').at(-1).props)
  assert.deepEqual(resets().map(r => r['aria-label']), ['重置 other', '重置 missing'])
  const input = () => ui.byType('dsh-input')[0].props
  act(() => input().onChange({target: {value: '54321'}}))
  await ui.change('en')
  assert.equal(resets()[0]['aria-label'], 'Reset other')
  const reset = resets()[0].onClick
  await act(async () => { reset(); reset() })
  assert.deepEqual(writes, [{accountId: 'active-account', modelId: 'other', contextWindow: null}])
  assert.equal(modelSelect(ui).value, 'sample')
  assert.equal(input().value, '54321')
  assert.deepEqual(resets().map(r => r['aria-label']), ['Reset missing'])
})

test('a row reset clears the target draft only on success', async t => {
  let attempts = 0
  const ui = await mount(t, custom, {async setContextWindow() {
    if (++attempts === 1) return failure('failed')
    return ok({...custom, models: [custom.models[0], {...custom.models[1], contextWindowOverride: undefined}],
      contextWindowOverrides: custom.contextWindowOverrides.slice(1)})
  }}, 'en')
  toggle(ui, 'Context window')
  act(() => overrideRows(ui)[0].findByProps({className: 'siwc-override'}).props.onClick())
  const input = () => ui.byType('dsh-input')[0].props
  act(() => input().onChange({target: {value: '5555'}}))
  await act(async () => click(ui, 'Reset other'))
  assert.equal(input().value, '5555')
  assert.equal(overrideRows(ui).length, 2)
  await act(async () => click(ui, 'Reset other'))
  assert.equal(modelSelect(ui).value, 'other')
  assert.equal(input().value, '')
  assert.equal(input().placeholder, '4096')
})

test('reset all confirms once for this account, blocks repeat clicks, and updates saved rows and editor together', async t => {
  let finish
  const writes = []
  const ui = await mount(t, custom, {
    clearContextWindows(setting) {
      writes.push({...setting})
      return new Promise(resolve => { finish = () => resolve(ok({...custom, contextWindowOverrides: [],
        models: [custom.models[0], {id: 'other', name: 'Other model', contextWindow: 4096, defaultContextWindow: 4096}]})) })
    },
  })
  toggle(ui, '上下文窗口')
  act(() => overrideRows(ui)[0].findByProps({className: 'siwc-override'}).props.onClick())
  const input = () => ui.byType('dsh-input')[0].props
  assert.equal(input().value, '8192')
  click(ui, '全部重置')
  includes(ui, '要重置当前账号的所有自定义上下文窗口吗？', '确认重置')
  await ui.change('en')
  includes(ui, 'Reset all custom context windows for the current account?', 'Cancel', 'Confirm reset')
  click(ui, 'Cancel')
  assert.deepEqual(writes, [])
  click(ui, 'Reset all')
  const confirm = ui.byType('button').find(node => node.children[0] === 'Confirm reset').props.onClick
  act(() => { confirm(); confirm() })
  assert.deepEqual(writes, [{accountId: 'active-account', expected: custom.contextWindowOverrides}])
  assert.equal(input().disabled, true)
  assert.ok(overrideRows(ui).every(row => row.findAllByType('button').every(button => button.props.disabled)))
  assert.ok(ui.byType('button').find(node => node.children[0] === 'Resetting…')?.props.disabled)
  await act(async () => finish())
  assert.equal(overrideRows(ui).length, 0)
  assert.equal(input().value, '')
  assert.equal(input().placeholder, '4096')
  includes(ui, 'Current: 4,096')
  assert.equal(modelSelect(ui).value, 'other')
  assert.equal(ui.byType('button').find(node => node.children[0] === 'Reset').props.disabled, true)
})

test('refresh, collapse and account changes dismiss reset confirmation without carrying a draft to another account', async t => {
  const writes = []
  const ui = await mount(t, custom, {
    async clearContextWindows(value) { writes.push(value); return ok(custom) },
    async refreshModels() { return ok({...custom, contextWindowOverrides: custom.contextWindowOverrides.slice(0, 1)}) },
    async switchAccount(activeAccountId) { return ok({...custom, activeAccountId}) },
  }, 'en')
  toggle(ui, 'Context window')
  const input = () => ui.byType('dsh-input')[0].props
  act(() => input().onChange({target: {value: '4321'}}))
  for (const action of ['status', 'refreshModels', 'switchAccount']) {
    click(ui, 'Reset all')
    const confirm = ui.byType('button').find(node => node.children[0] === 'Confirm reset').props.onClick
    await act(async () => {
      const pending = ui.controller.run(action, action === 'switchAccount' ? 'second-account' : undefined)
      confirm()
      await pending
      confirm()
    })
    assert.deepEqual(writes, [])
    assert.ok(!ui.text().includes('Confirm reset'))
    if (action === 'switchAccount') toggle(ui, 'Context window')
    assert.equal(input().value, action === 'switchAccount' ? '' : '4321')
  }
  click(ui, 'Reset all')
  toggle(ui, 'Context window')
  toggle(ui, 'Context window')
  assert.ok(!ui.text().includes('Confirm reset'))
  await act(async () => ui.controller.run('switchAccount', 'active-account'))
  toggle(ui, 'Context window')
  assert.equal(input().value, '4321')
})

test('a failed reset retains the list and draft, then retry clears saved values only', async t => {
  let attempts = 0
  const ui = await mount(t, custom, {
    async clearContextWindows() {
      return ++attempts === 1 ? failure('上下文窗口设置已变更，请刷新后重试。') : ok({...connected, contextWindowOverrides: []})
    },
  }, 'en')
  toggle(ui, 'Context window')
  const input = () => ui.byType('dsh-input')[0].props
  act(() => input().onChange({target: {value: '1234'}}))
  click(ui, 'Reset all')
  await act(async () => click(ui, 'Confirm reset'))
  assert.equal(input().value, '1234')
  assert.equal(overrideRows(ui).length, 2)
  includes(ui, 'Context window settings changed. Refresh and try again.')
  await ui.change('zh')
  includes(ui, '上下文窗口设置已变更，请刷新后重试。')
  click(ui, '全部重置')
  await act(async () => click(ui, '确认重置'))
  assert.equal(overrideRows(ui).length, 0)
  assert.equal(input().value, '1234')
  assert.equal(attempts, 2)
})

test('status and RPC errors use fixed bilingual messages and never retain unknown details', async t => {
  const secret = 'PRIVATE_CANARY'
  const ui = await mount(t, {...connected, error: `登录已超时，请重试。${secret}`}, {
    async refreshModels() { return failure(`credential=${secret}`) },
    async setBackgroundAllowed() { return failure(`__proto__${secret}`) },
    async removeAccount() { return ok({...connected, error: `ChatGPT 请求失败（${secret}，字段 ${secret}）。`}) },
  })
  const safe = () => {
    assert.ok(!ui.text().includes(secret))
    assert.ok(!JSON.stringify(ui.controller.getSnapshot()).includes(secret))
  }
  safe()
  includes(ui, '操作失败，请重试。')
  await act(async () => ui.controller.run('refreshModels'))
  await act(async () => ui.controller.run('setBackgroundAllowed', false))
  safe()
  await ui.change('en')
  safe()
  assert.equal(ui.text().split('The operation failed. Try again.').length, 3)
  await act(async () => ui.controller.run('removeAccount', 'active-account'))
  safe()
  includes(ui, 'The ChatGPT request failed.')
  await ui.change('zh')
  safe()
  includes(ui, 'ChatGPT 请求失败。')
})

test('initial transport failure and retry use the active language', async t => {
  let recover = false
  const ui = await mount(t, signedOut, {async status() {
    if (!recover) throw new Error('PRIVATE_CANARY')
    return ok(signedOut)
  }})
  const language = () => ui.byType('div')[0].props.lang
  assert.equal(language(), 'zh')
  assert.equal(ui.text(), '连接 DSH 服务失败，请重试。 重试')
  await ui.change('en')
  assert.equal(language(), 'en')
  assert.equal(ui.text(), 'Could not connect to DSH. Try again. Retry')
  recover = true
  await act(async () => click(ui, 'Retry'))
  assert.equal(language(), 'en')
  includes(ui, 'Continue with ChatGPT')
})

test('login, model and account errors are retranslated in place across all RPC paths', async t => {
  const ui = await mount(t, {...connected, error: '登录已超时，请重试。'}, {
    async refreshModels() { return failure('ChatGPT 模型目录格式错误。') },
    async setContextWindow() { return failure('当前账号已变更，请刷新后重试。') },
    async removeAccount() { return ok({...signedOut, error: '已退出本机连接；远程撤销尚未确认，可在 ChatGPT 设置中断开应用。'}) },
    async addAccount() { throw new Error('启动本机登录回调失败，请重试。') },
  })
  includes(ui, '登录已超时，请重试。')
  await ui.change('en')
  includes(ui, 'Sign-in timed out. Try again.')
  await act(async () => ui.controller.run('refreshModels'))
  includes(ui, 'The ChatGPT model list is invalid.')
  await act(async () => ui.controller.run('setContextWindow', {accountId: 'a', modelId: 'm', contextWindow: 32}))
  includes(ui, 'The active account changed. Refresh and try again.')
  await ui.change('zh')
  includes(ui, '当前账号已变更，请刷新后重试。', 'ChatGPT 模型目录格式错误。')
  await act(async () => ui.controller.run('removeAccount', 'active-account'))
  includes(ui, '已退出本机连接；远程撤销尚未确认，可在 ChatGPT 设置中断开应用。')
  await ui.change('en')
  includes(ui, 'Signed out on this device. Revocation is unconfirmed. You can disconnect the app in ChatGPT settings.')
  await act(async () => ui.controller.run('addAccount'))
  includes(ui, 'Could not start the local sign-in callback. Try again.')
  const initial = await mount(t, signedOut, {status: async () => failure('ChatGPT 主机标识记录无效。')}, 'en')
  assert.equal(initial.text(), 'The saved ChatGPT host ID is invalid. Retry')
  await initial.change('zh')
  assert.equal(initial.text(), 'ChatGPT 主机标识记录无效。 重试')
})

// The wire format has no message IDs. Catch drift in the literal messages emitted by
// sign-in, account storage, catalog refresh, settings validation and provider failures.
test('every fixed settings error from the plugin has a specific English translation', () => {
  const sources = ['api/controller', 'api/browser', 'auth/index', 'auth/loopback', 'auth/protocol',
    'storage/accounts', 'storage/state', 'policy/authorize', 'provider/catalog', 'provider/errors',
    'provider/http', 'client/controller']
  const messages = new Set()
  for (const source of sources) {
    const text = readFileSync(new URL(`../src/${source}.ts`, import.meta.url), 'utf8')
    for (const [, message] of text.matchAll(/'([^'\n]*\p{Script=Han}[^'\n]*)'/gu)) messages.add(message)
  }
  assert.ok(messages.has('请先刷新模型目录并选择模型。'))
  for (const message of messages) {
    const {zh, en} = settingsError(message)
    assert.equal(zh, message)
    assert.notEqual(en, settingsError('unknown').en, message)
    assert.match(en, /[A-Za-z]/)
    assert.doesNotMatch(en, /\p{Script=Han}/u)
  }
})
