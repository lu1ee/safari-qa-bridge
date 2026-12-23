import { webcrypto } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { startBridge } from '../server/bridge.mjs'

test('extension pairs, reads a video, pauses on tab switch and revokes through the HTTP server', async t => {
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
  let timer
  t.after(() => {
    clearTimeout(timer)
    bridge.close()
    rmSync(home, { recursive: true, force: true })
  })
  const event = () => ({ addListener(listener) { this.fire = listener } })
  const origin = 'safari-web-extension://00000000-1234-4321-abcd-1234567890ab'
  const runtime = { id: 'test', getURL: file => origin + '/' + file, onMessage: event() }
  const tab = { id: 1, windowId: 7, active: true, url: 'http://localhost:3000/demo', status: 'complete' }
  const browser = {
    storage: { local: storage(), session: storage() },
    alarms: { onAlarm: event(), create() {}, clear() {} },
    runtime, windows: { getLastFocused: async () => ({ id: 7, focused: true }), onFocusChanged: event() },
    tabs: { query: async () => [tab], get: async () => tab, onUpdated: event(), onRemoved: event(), onActivated: event() },
    scripting: { executeScript: async ({ func, args, target }) => {
      assert.equal(target.tabId, tab.id)
      return [{ result: func(...args) }]
    } }
  }
  const document = { title: 'New', visibilityState: 'visible', querySelector: () => null,
    querySelectorAll: s => s === 'video' ? [{ currentTime: 3, paused: false, videoWidth: 1920, duration: 22 }] : [] }
  const window = {}
  window.top = window
  const code = readFileSync(join(home, '.safari-qa', 'pair-code'), 'utf8').trim()
  const context = vm.createContext({
    browser, URL, document, window, TextEncoder, crypto: webcrypto, location: new URL(tab.url), AbortSignal, clearTimeout,
    setTimeout(callback) { return timer = setTimeout(callback, 10) },
    fetch(url, opts) {
      assert.ok(!opts.body.includes(code))
      assert.equal(new URL(url).origin, 'http://127.0.0.1:47831')
      return fetch(bridge.url + new URL(url).pathname, { ...opts, headers: { ...opts.headers, origin } })
    }
  })
  for (const f of ['page', 'background']) {
    vm.runInContext(readFileSync(new URL('../extension/' + f + '.js', import.meta.url), 'utf8'), context)
  }
  const msg = request => runtime.onMessage.fire(request, { id: runtime.id, url: runtime.getURL('popup.html') })
  assert.equal((await msg({ type: 'pair', code })).connected, true)
  const video = await bridge.call('safari_video')
  assert.deepEqual(JSON.parse(video.content[0].text), [{ time: 3, paused: false, width: 1920, duration: 22 }])
  tab.active = false
  assert.equal((await bridge.call('safari_video')).isError, true)
  tab.active = true
  assert.equal((await bridge.call('safari_video')).isError, false)
  // Losing the server leaves the tab approved. No popup action or code is required.
  bridge.close()
  bridge = await startBridge({ home, port: 0 })
  for (let i = 0; i < 100 && !JSON.parse(bridge.call('safari_status').content[0].text).paired; i++)
    await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal((await bridge.call('safari_video')).isError, false)
  assert.equal((await msg({ type: 'release' })).trusted, true)
  bridge.close()
  bridge = await startBridge({ home, port: 0 })
  assert.equal((await msg({ type: 'pair' })).connected, true)
  assert.equal((await bridge.call('safari_video')).isError, false)
  assert.equal((await msg({ type: 'disconnect' })).connected, false)
  for (let i = 0; i < 30 && JSON.parse(bridge.call('safari_status').content[0].text).paired; i++)
    await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal((await bridge.call('safari_video')).isError, true)
  assert.equal(JSON.parse(bridge.call('safari_status').content[0].text).remembered, false)
  assert.equal((await msg({ type: 'pair', code })).connected, false)
})
