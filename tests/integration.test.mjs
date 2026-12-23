import { pageFixture } from './page-fixture.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { startBridge } from '../server/bridge.mjs'

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'safari-ext-it-'))
  let bridge = await startBridge({ home, port: 0 })
  const storage = () => {
    const state = new Map()
    return {
      get: async key => typeof key === 'string' ? { [key]: state.get(key) } : Object.fromEntries(state),
      set: async values => Object.entries(values).forEach(([k, v]) => state.set(k, structuredClone(v))),
      remove: async key => state.delete(key),
    }
  }
  let timer, closed = false
  t.after(() => {
    closed = true
    clearTimeout(timer)
    bridge.close()
    rmSync(home, { recursive: true, force: true })
  })
  const event = () => ({ addListener(listener) { this.fire = listener } })
  const origin = 'safari-web-extension://00000000-1234-4321-abcd-1234567890ab'
  const runtime = { id: 'test', getURL: file => origin + '/' + file, onMessage: event() }
  const tab = { id: 1, windowId: 7, active: true, url: 'http://localhost:3000/demo', status: 'complete' }
  const otherTab = { ...tab, id: 2, active: false }
  const win = { id: tab.windowId, focused: true }
  const injections = []
  let captures = 0
  const browser = {
    storage: { local: storage(), session: storage() },
    alarms: { onAlarm: event(), create() {}, clear() {} },
    runtime, windows: { getLastFocused: async () => win, onFocusChanged: event() },
    tabs: {
      query: async () => [tab.active ? tab : otherTab],
      get: async id => [tab, otherTab].find(candidate => candidate.id === id),
      captureVisibleTab: async () => { captures++; return 'data:image/jpeg;base64,/9j/2Q==' },
      onUpdated: event(), onRemoved: event(), onActivated: event(),
    },
    scripting: { executeScript: async ({ func, args, target, world }) => {
      if (func.name === 'runDiagnostics') {
        assert.equal(world, 'MAIN')
        assert.equal(args.length, 3)
        assert.equal(args[2], new URL(tab.url).origin)
        assert.equal(args[1], tab.url)
      }
      injections.push({ id: target.tabId, action: args[0], background: args[5] })
      assert.equal(target.tabId, tab.id)
      const run = vm.runInContext('(' + func.toString() + ')', page)
      return [{ result: await run(...args) }]
    } }
  }
  const dom = pageFixture(tab.url)
  const { document } = dom.globals
  const query = document.querySelectorAll.bind(document)
  document.querySelectorAll = s => s === 'video'
    ? [{ currentTime: 3, paused: false, videoWidth: 1920, duration: 22 }] : query(s)
  const sample = 'fixture-only-input'
  Object.assign(dom.globals.window, {
    console: { error() {}, warn() {} }, addEventListener() {}, removeEventListener() {},
  })
  const page = vm.createContext({
    performance: { now: () => 10 },
    PerformanceObserver: class { observe() {} disconnect() {} },
    setInterval() {}, clearInterval() {},
    ...dom.globals,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
  })
  let echoed = false
  const code = readFileSync(join(home, '.safari-qa', 'pair-code'), 'utf8').trim()
  const context = vm.createContext({
    browser, URL, AbortSignal, clearTimeout, TextEncoder, crypto: dom.globals.crypto,
    setTimeout(callback) {
      if (closed) return
      return timer = setTimeout(callback, 10)
    },
    fetch(url, opts) {
      assert.ok(!opts.body.includes(code))
      if (new URL(url).pathname === '/result') echoed ||= opts.body.includes(sample)
      assert.equal(new URL(url).origin, 'http://127.0.0.1:47831')
      return fetch(bridge.url + new URL(url).pathname, { ...opts, headers: { ...opts.headers, origin } })
    }
  })
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'))
  for (const script of manifest.background.scripts) {
    vm.runInContext(readFileSync(new URL('../extension/' + script, import.meta.url), 'utf8'), context)
  }
  const msg = request => runtime.onMessage.fire(request.type === 'pair'
    ? { tabId: tab.id, origin: new URL(tab.url).origin, ...request } : request, { id: runtime.id, url: runtime.getURL('popup.html') })
  async function restart() {
    bridge.close()
    bridge = await startBridge({ home, port: 0 })
    return bridge
  }
  async function reconnected() {
    for (let i = 0; i < 100; i++) {
      if (JSON.parse(bridge.call('safari_status').content[0].text).paired) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.fail('Extension failed to reconnect')
  }
  return { bridge, browser, dom, tab, otherTab, win, msg, code, sample, injections, restart, reconnected,
    captures: () => captures, echoed: () => echoed }
}

test('extension pairs, handles input and popup approval, resumes and revokes via HTTP', async t => {
  const env = await fixture(t)
  const { browser, dom, tab, msg, code, sample, echoed } = env
  let { bridge } = env
  const initial = await msg({ type: 'pair', code })
  assert.equal(initial.connected, true)
  assert.equal(initial.background, false)
  const video = await bridge.call('safari_video')
  assert.deepEqual(JSON.parse(video.content[0].text), [{ time: 3, paused: false, width: 1920, duration: 22 }])
  dom.focus(dom.input)
  const fill = await bridge.call('safari_fill', { selector: 'field:1', text: sample })
  assert.ok(!JSON.stringify(fill).includes(sample))
  assert.deepEqual(JSON.parse(fill.content[0].text), { ok: true })
  assert.ok(dom.input.value === sample)
  assert.ok(!echoed())
  for (const store of [browser.storage.local, browser.storage.session])
    assert.ok(!JSON.stringify(await store.get()).includes(sample))

  dom.focus(dom.button)
  dom.button.innerText = 'Delete'
  const click = () => bridge.call('safari_click', { selector: 'item:1' })
  async function requestApproval() {
    const payload = JSON.parse((await click()).content[0].text)
    assert.deepEqual(Object.keys(payload).sort(), ['approvalRequired', 'expiresAt'])
    assert.equal(payload.approvalRequired, true)
    const { pending } = await msg({ type: 'status' })
    assert.ok(pending.ticket && pending.expiresAt === payload.expiresAt)
    return pending.ticket
  }
  const first = await requestApproval()
  assert.equal(dom.button.clicks, 0)
  assert.ok((await bridge.call('safari_approve', { ticket: first })).isError)
  assert.deepEqual(JSON.parse((await click()).content[0].text), { error: 'approval_pending' })
  assert.equal((await msg({ type: 'reject', ticket: first })).decision, 'rejected')
  assert.equal(dom.button.clicks, 0)
  const ticket = await requestApproval()
  assert.equal((await msg({ type: 'approve', ticket })).decision, 'approved')
  assert.equal(dom.button.clicks, 1)
  assert.equal((await msg({ type: 'approve', ticket })).decision, 'invalid')
  assert.equal(dom.button.clicks, 1)
  dom.button.innerText = 'Next'
  tab.active = false
  assert.deepEqual(JSON.parse((await bridge.call('safari_video')).content[0].text), { error: 'tab_not_ready' })
  tab.active = true
  assert.equal((await bridge.call('safari_video')).isError, false)
  // A ticket issued before a server restart cannot authorize a click in the new session.
  dom.button.innerText = 'Delete'
  const stale = await requestApproval()
  bridge = await env.restart()
  const decision = (await msg({ type: 'approve', ticket: stale })).decision
  assert.ok(['invalid', 'failed'].includes(decision))
  assert.equal(dom.button.clicks, 1)
  dom.button.innerText = 'Next'
  // Losing the server leaves the tab approved. No popup action or code is required.
  await env.reconnected()
  assert.equal((await bridge.call('safari_video')).isError, false)
  assert.equal((await msg({ type: 'release' })).trusted, true)
  bridge = await env.restart()
  assert.equal((await msg({ type: 'pair' })).connected, true)
  assert.equal((await bridge.call('safari_video')).isError, false)
  assert.equal((await msg({ type: 'disconnect' })).connected, false)
  for (let i = 0; i < 30 && JSON.parse(bridge.call('safari_status').content[0].text).paired; i++)
    await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal((await bridge.call('safari_video')).isError, true)
  assert.equal(JSON.parse(bridge.call('safari_status').content[0].text).remembered, false)
  assert.equal((await msg({ type: 'pair', code })).connected, false)
})

test('background opt-in stays with the approved tab and excludes sensitive actions and capture', async t => {
  const env = await fixture(t)
  const { dom, browser, tab, otherTab, win, msg, code, injections, sample } = env
  let { bridge } = env
  const call = async (name, args) => JSON.parse((await bridge.call('safari_' + name, args)).content[0].text)
  const paired = await msg({ type: 'pair', code, background: true, capture: true })
  assert.ok(paired.connected && paired.background && paired.capture)
  assert.equal((await call('inspect')).visibilityState, 'visible')
  assert.ok(injections.every(entry => entry.background !== true))
  assert.ok((await call('inspect', { background: true })).error)

  function activate(target) {
    tab.active = target === tab
    otherTab.active = target === otherTab
    dom.globals.document.visibilityState = tab.active ? 'visible' : 'hidden'
    browser.tabs.onActivated.fire({ tabId: target.id, windowId: win.id })
  }
  activate(otherTab)
  const start = injections.length
  const item = { selector: 'item:1' }
  assert.equal((await call('inspect')).visibilityState, 'hidden')
  assert.equal((await call('video'))[0].time, 3)
  assert.deepEqual(await call('scroll', item), { ok: true })
  assert.ok(dom.button.scrolled)
  assert.deepEqual(await call('click', item), { ok: true })
  assert.equal(dom.button.clicks, 1)
  dom.focus(dom.input)
  assert.deepEqual(await call('fill', { selector: 'field:1', text: sample }), { ok: true })
  assert.ok(dom.input.value === sample && !env.echoed())
  dom.focus(dom.button)
  dom.button.innerText = 'Delete'
  assert.deepEqual(await call('click', item), { error: 'foreground_required' })
  assert.equal(dom.button.clicks, 1)
  assert.ok(!(await msg({ type: 'status' })).pending)
  assert.deepEqual(await call('screenshot'), { error: 'tab_not_ready' })
  assert.equal(env.captures(), 0)
  assert.ok(injections.slice(start).every(entry => entry.background === true))

  bridge = await env.restart()
  await env.reconnected()
  assert.equal((await call('inspect')).visibilityState, 'hidden')
  assert.ok((await msg({ type: 'status' })).background)
  assert.ok(injections.every(entry => entry.id === tab.id))
  activate(tab)
  win.focused = false
  browser.windows.onFocusChanged.fire(-1)
  assert.equal((await call('video'))[0].time, 3)
  assert.equal(injections.at(-1).background, true)
  assert.deepEqual(await call('click', item), { error: 'foreground_required' })
  assert.equal(dom.button.clicks, 1)
  win.focused = true
  browser.windows.onFocusChanged.fire(win.id)
  assert.equal((await call('inspect')).visibilityState, 'visible')
  assert.notEqual(injections.at(-1).background, true)
  await msg({ type: 'release' })
  assert.equal((await msg({ type: 'pair' })).background, false)
  activate(otherTab)
  assert.deepEqual(await call('inspect'), { error: 'tab_not_ready' })
  assert.ok(injections.every(entry => entry.id === tab.id))
  await msg({ type: 'disconnect' })
})

test('foreground hover, focus traversal and Enter use simulation and single-use approval', async t => {
  const { bridge, dom, tab, win, msg, code, injections } = await fixture(t)
  assert.ok((await msg({ type: 'pair', code, background: true })).connected)
  const call = async (name, args) => JSON.parse((await bridge.call('safari_' + name, args)).content[0].text)
  const hover = selector => call('hover', { selector })
  const key = key => call('key', { key })
  const simulated = mode => ({ ok: true, simulated: true, mode })
  assert.deepEqual(await hover('item:1'), simulated('pointer-events'))
  assert.ok(dom.button.events.includes('pointerover'))
  assert.deepEqual(await hover('none'), simulated('pointer-events'))
  assert.ok(dom.button.events.includes('pointerout'))
  assert.equal(dom.button.clicks, 0)

  dom.button.focus()
  assert.deepEqual(await key('Tab'), simulated('focus'))
  assert.ok(dom.globals.document.activeElement === dom.input)
  assert.deepEqual(await key('Shift+Tab'), simulated('focus'))
  assert.ok(dom.globals.document.activeElement === dom.button)
  assert.deepEqual(await key('Enter'), simulated('click'))
  assert.equal(dom.button.clicks, 1)

  dom.button.innerText = 'Delete'
  const approval = await key('Enter')
  assert.equal(approval.approvalRequired, true)
  const { pending } = await msg({ type: 'status' })
  assert.equal(pending.action, 'key')
  assert.ok(pending.ticket && !Object.hasOwn(approval, 'ticket'))
  assert.deepEqual(await key('Enter'), { error: 'approval_pending' })
  assert.deepEqual(await hover('none'), { error: 'approval_pending' })
  assert.equal(dom.button.clicks, 1)
  const approve = () => msg({ type: 'approve', ticket: pending.ticket })
  assert.equal((await approve()).decision, 'approved')
  assert.equal((await approve()).decision, 'invalid')
  assert.equal(dom.button.clicks, 2)

  const count = injections.length
  for (const inactiveTab of [true, false]) {
    tab.active = !inactiveTab
    win.focused = inactiveTab
    assert.deepEqual(await hover('item:1'), { error: 'foreground_required' })
    assert.deepEqual(await key('Enter'), { error: 'foreground_required' })
    assert.deepEqual(await key('Tab'), { error: 'foreground_required' })
  }
  assert.equal(injections.length, count)
  assert.equal(dom.button.clicks, 2)
  await msg({ type: 'disconnect' })
})

test('diagnostics require a separate foreground opt-in and relay only classified events', async t => {
  const { bridge, dom, tab, msg, code, injections, sample, echoed, browser } = await fixture(t)
  const call = async operation =>
    JSON.parse((await bridge.call('safari_diagnostics', { operation })).content[0].text)
  assert.ok((await msg({ type: 'pair', code, background: true })).connected)
  assert.deepEqual(await call('start'), { error: 'diagnostics_not_allowed' })
  assert.ok(!injections.some(entry => entry.action === 'start'))
  await msg({ type: 'release' })
  const paired = await msg({ type: 'pair', diagnostics: true, background: true })
  assert.ok(paired.connected && paired.diagnostics)
  tab.active = false
  assert.deepEqual(await call('start'), { error: 'foreground_required' })
  tab.active = true
  const original = dom.globals.window.console.error
  assert.deepEqual(await call('start'), { active: true, events: [] })
  dom.globals.window.console.error('Hydration failed', sample)
  assert.deepEqual(await call('read'), { active: true, events: [
    { kind: 'console_error', at: 0, category: 'hydration', status: null, duration: null },
  ] })
  assert.deepEqual(await call('clear'), { active: true, events: [] })
  assert.deepEqual(await call('read'), { active: true, events: [] })
  assert.deepEqual(await call('stop'), { active: false, events: [] })
  assert.equal(dom.globals.window.console.error, original)

  const execute = browser.scripting.executeScript
  browser.scripting.executeScript = request => request.world === 'MAIN' && request.args[0] === 'read'
    ? Promise.resolve([{ result: { active: true, events: [], message: sample } }]) : execute(request)
  assert.deepEqual(await call('start'), { active: true, events: [] })
  assert.deepEqual(await call('read'), { error: 'diagnostics_invalid' })
  assert.ok(!echoed())
  await msg({ type: 'disconnect' })
})

test('a protected screen revokes diagnostics before the next read', async t => {
  const { bridge, dom, msg, code, injections, sample, echoed } = await fixture(t)
  assert.ok((await msg({ type: 'pair', code, diagnostics: true })).connected)
  const call = operation => bridge.call('safari_diagnostics', { operation })
  const original = dom.globals.window.console.warn
  assert.equal((await call('start')).isError, false)
  dom.globals.window.console.warn(sample)
  dom.globals.document.title = 'Payment'
  assert.ok((await call('read')).isError)
  assert.ok(!injections.some(entry => entry.action === 'read'))
  assert.ok(!echoed())
  assert.equal((await msg({ type: 'status' })).connected, false)
  assert.equal(dom.globals.window.console.warn, original)
})

test('a custom HTTPS site is reported only during its approval and scoped across renewal', async t => {
  const { bridge, browser, dom, tab, code, msg, restart, reconnected } = await fixture(t)
  const origin = 'https://demo.example:8443'
  tab.url = origin + '/demo?list=3'
  dom.globals.location.href = tab.url
  const status = server => JSON.parse(server.call('safari_status').content[0].text)
  assert.equal(status(bridge).origin, null)
  assert.equal((await msg({ type: 'pair', code })).error, 'site_not_allowed')
  await msg({ type: 'allowSite', origin, tabId: tab.id })
  assert.equal(status(bridge).origin, null)
  assert.ok((await msg({ type: 'pair', code, diagnostics: true })).connected)
  assert.equal(status(bridge).origin, origin)
  assert.equal((await bridge.call('safari_inspect')).isError, false)
  assert.equal((await bridge.call('safari_diagnostics', { operation: 'start' })).isError, false)
  const next = await restart()
  await reconnected()
  assert.equal(status(next).origin, origin)
  tab.url = 'http://localhost:3000/en'
  dom.globals.location.href = tab.url
  await browser.tabs.onUpdated.fire(tab.id, { url: tab.url })
  for (let n = 0; n < 30 && status(next).paired; n++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(status(next).origin, null)
  assert.ok((await next.call('safari_inspect')).isError)
})
