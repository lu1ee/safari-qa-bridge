import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { startBridge } from './bridge.mjs'
import { serve } from './index.mjs'

const origin = 'http://localhost:3000'
const extension = 'safari-web-extension://12345678-1234-1234-1234-123456789abc'

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'safari-qa-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

async function fixture(t, timeout = 10000, home = temporaryHome(t)) {
  let time = Date.now()
  const bridge = await startBridge({ home, port: 0, timeout, now: () => time })
  const input = new PassThrough()
  const output = new PassThrough()
  serve(bridge, input, output)
  t.after(() => { input.end(); bridge.close() })
  let serial = 0
  const callbacks = new Map()
  output.on('data', line => {
    const response = JSON.parse(line)
    assert.ok(callbacks.has(response.id))
    callbacks.get(response.id)(response)
    callbacks.delete(response.id)
  })
  function rpc(method, params) {
    return new Promise(resolve => {
      const id = ++serial
      callbacks.set(id, resolve)
      input.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
    })
  }
  const call = async (name, args) =>
    (await rpc('tools/call', { name: 'safari_' + name, arguments: args })).result
  const directory = join(home, '.safari-qa')
  const file = join(directory, 'pair-code')
  const code = () => readFileSync(file, 'utf8').trim()
  let token
  function post(path, body = {}, headers = {}, method = 'POST') {
    return new Promise((resolve, reject) => {
      const req = request(bridge.url + path, {
        method, headers: { Origin: extension, 'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
      }, res => {
        let bytes = ''
        res.on('data', data => { bytes += data })
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
          data: bytes ? JSON.parse(bytes) : null }))
      })
      req.on('error', reject)
      req.end(typeof body === 'string' ? body : JSON.stringify(body))
    })
  }
  const sign = (key, data) => createHmac('sha256', key).update(data).digest('hex')
  const derived = () => sign(code(), 'safari-qa-device-v1')
  let key
  async function proof(action, credential = key ?? derived()) {
    const { nonce } = (await post('/challenge')).data
    assert.ok(/^[a-f0-9]{64}$/.test(nonce))
    return { nonce, proof: sign(credential, action + ':' + nonce) }
  }
  async function pair(credential = key ?? derived()) {
    const enrolling = existsSync(file)
    const body = await proof('connect', credential)
    const res = await post('/connect', body)
    assert.equal(res.status, 200)
    assert.equal(res.data.expiresAt, time + 900000)
    assert.ok(/^[a-f0-9]{64}$/.test(res.data.token))
    token = res.data.token
    key = enrolling ? sign(credential, 'device:' + body.nonce) : credential
    assert.ok(res.data.proof === sign(credential, ['session', body.nonce, token, time + 900000].join(':')))
    assert.ok(!existsSync(file))
    return { token, body, key }
  }
  const status = async () => JSON.parse((await call('status')).content[0].text)
  return { post, pair, directory, code, rpc, call, input, proof, status, derived, close: bridge.close,
    advance: ms => { time += ms } }
}

test('stdio handshake, twelve tools, closed argument schemas and one delivery per command', async t => {
  const { rpc, input, call, post, pair } = await fixture(t)
  const init = (await rpc('initialize', { protocolVersion: '2025-06-18' })).result
  assert.equal(init.protocolVersion, '2025-06-18')
  assert.equal(init.serverInfo.version, '0.8.0')
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  assert.deepEqual((await rpc('ping')).result, {})
  const { tools } = (await rpc('tools/list')).result
  assert.equal(tools.length, 12)
  assert.ok(!tools.some(tool => tool.name.includes('approv')))
  const fill = tools.find(tool => tool.name === 'safari_fill')
  assert.deepEqual(fill.inputSchema.required, ['selector', 'text'])
  assert.equal(fill.inputSchema.properties.text.maxLength, 2000)
  assert.equal(fill.inputSchema.additionalProperties, false)
  assert.equal((await rpc('unknown')).error.code, -32601)
  assert.equal((await call('inspect')).isError, true)
  await pair()
  for (const [name, args] of [['eval', {}], ['click', {}], ['scroll', { selector: ' ' }],
    ['inspect', { script: 'x' }], ['click', { selector: 'x', value: 'x' }]]) {
    assert.equal((await call(name, args)).isError, true)
  }
  for (const action of ['click', 'scroll', 'video', 'inspect', 'screenshot']) {
    const args = ['click', 'scroll'].includes(action) ? { selector: '#test' } : {}
    const response = call(action, args)
    assert.equal((await call('video')).isError, true)
    const { command } = (await post('/poll')).data
    assert.equal(command.action, action)
    assert.deepEqual(command.args, args)
    assert.equal((await post('/poll')).data.command, null)
    assert.equal((await post('/result', { id: 'wrong', result: {} })).status, 409)
    const image = action === 'screenshot'
    const result = image ? { data: '/9j/2Q==', mimeType: 'image/jpeg' } : { ok: true }
    if (image) assert.equal((await post('/result', { id: command.id, result: {} })).status, 400)
    assert.equal((await post('/result', { id: command.id, result })).status, 200)
    assert.deepEqual((await response).content[0], image ? { type: 'image', ...result }
      : { type: 'text', text: JSON.stringify(result) })
  }
})

const other = { Origin: extension.replace('1234', '8888') }

test('reject invalid Host, origin, MIME, size, proof, stale nonce and replay', async t => {
  const { directory, post, pair, proof, advance } = await fixture(t)
  assert.equal(statSync(directory).mode & 0o777, 0o700)
  assert.equal(statSync(join(directory, 'pair-code')).mode & 0o777, 0o600)
  assert.equal((await post('/pair')).status, 403)
  assert.equal((await post('/challenge', {}, { Host: 'localhost' })).status, 403)
  assert.equal((await post('/challenge', {}, { Origin: origin })).status, 403)
  assert.equal((await post('/challenge', {}, { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await post('/challenge', 'x'.repeat(4200))).status, 413)
  assert.equal((await post('/challenge', '{')).status, 400)
  const preflight = await post('/challenge', '', {}, 'OPTIONS')
  assert.equal(preflight.headers['access-control-allow-origin'], extension)
  const first = await proof('connect')
  assert.equal((await post('/connect', first, other)).status, 403)
  assert.equal((await post('/connect', { ...first, proof: '0'.repeat(64) })).status, 403)
  assert.equal((await post('/connect', first)).status, 403)
  const stale = await proof('connect')
  advance(15000)
  assert.equal((await post('/connect', stale)).status, 403)
  const { body } = await pair()
  assert.equal((await post('/connect', body)).status, 403)
  assert.equal((await post('/forget', await proof('connect'))).status, 403)
  assert.equal((await post('/poll', {}, { Authorization: 'Bearer invalid' })).status, 401)
  assert.equal((await post('/poll', {}, other)).status, 403)
  assert.equal((await post('/challenge', {}, other)).status, 403)
  assert.equal((await post('/poll')).status, 200)
})

test('restart remembers a private device but no session or old challenge', async t => {
  const home = temporaryHome(t)
  const a = await fixture(t, 10000, home)
  const initial = a.derived()
  const raw = a.code()
  const { token, key } = await a.pair()
  assert.notEqual(key, initial)
  assert.equal((await a.post('/connect', await a.proof('connect', initial))).status, 403)
  const previous = await a.proof('connect')
  const path = join(a.directory, 'device.json')
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.ok(!readFileSync(path, 'utf8').includes(token))
  assert.ok(!readFileSync(path, 'utf8').includes(raw))
  a.close()
  const b = await fixture(t, 10000, home)
  assert.ok(!existsSync(join(a.directory, 'pair-code')))
  assert.deepEqual(await b.status(), { remembered: true, paired: false, origin: null, expiresAt: null })
  assert.equal((await b.post('/challenge', {}, other)).status, 403)
  assert.equal((await b.post('/connect', previous)).status, 403)
  assert.equal((await b.post('/poll', {}, { Authorization: 'Bearer ' + token })).status, 401)
  await b.pair(key)
  b.close()
  chmodSync(path, 0o644)
  await assert.rejects(startBridge({ home, port: 0 }), /Unsafe device file/)
})

test('rotation preserves queued and delivered commands without replay', async t => {
  const { call, post, pair, advance } = await fixture(t)
  await pair()
  for (let i = 0; i < 89; i++) { advance(10000); await post('/poll') }
  const pending = call('click', { selector: '#test' })
  const { token } = await pair()
  const { id } = (await post('/poll')).data.command
  await pair()
  const result = { id, result: { ok: true } }
  assert.equal((await post('/result', result, { Authorization: 'Bearer ' + token })).status, 401)
  assert.equal((await post('/poll')).data.command, null)
  assert.equal((await post('/result', result)).status, 200)
  assert.equal((await pending).isError, false)
  assert.equal((await post('/result', result)).status, 409)
})

test('session expiry, heartbeat loss and revoke preserve only the device', async t => {
  const { call, post, pair, status, advance } = await fixture(t)
  for (const cause of ['expiry', 'heartbeat', 'revoke']) {
    await pair()
    if (cause === 'expiry') {
      for (let i = 0; i < 89; i++) { advance(10000); await post('/poll') }
    }
    const pending = call('inspect')
    const { id } = (await post('/poll')).data.command
    if (cause === 'revoke') assert.equal((await post('/revoke')).status, 200)
    else advance(cause === 'expiry' ? 10000 : 15000)
    assert.deepEqual(await status(), { remembered: true, paired: false, origin: null, expiresAt: null })
    assert.equal((await pending).isError, true)
    assert.equal((await post('/result', { id, result: {} })).status, 401)
    await pair()
    assert.equal((await post('/result', { id, result: {} })).status, 409)
  }
})

test('forget and MCP disconnect invalidate credentials, nonces, sessions and pending commands', async t => {
  for (const cause of ['forget', 'disconnect']) {
    const home = temporaryHome(t)
    const { call, post, code, pair, proof, status, directory, derived, close } = await fixture(t, 10000, home)
    const raw = code()
    const initial = derived()
    assert.equal((await post('/connect', await proof('connect', raw))).status, 403)
    const { key: old } = await pair(initial)
    const stale = await proof('connect')
    const pending = call('inspect')
    if (cause === 'forget') assert.equal((await post('/forget', await proof('forget'))).status, 200)
    else await call('disconnect')
    assert.equal((await pending).isError, true)
    assert.ok(!existsSync(join(directory, 'device.json')))
    assert.deepEqual(await status(), { remembered: false, paired: false, origin: null, expiresAt: null })
    assert.ok(code() !== raw)
    assert.equal((await post('/poll')).status, 401)
    assert.equal((await post('/connect', stale)).status, 403)
    assert.equal((await post('/connect', await proof('connect', old))).status, 403)
    close()
    const restarted = await fixture(t, 10000, home)
    assert.equal((await restarted.status()).remembered, false)
    assert.equal((await restarted.post('/connect', await restarted.proof('connect', old))).status, 403)
    await restarted.pair()
  }
})

test('timeout removes an undelivered command', async t => {
  const { pair, call, post } = await fixture(t, 40)
  await pair()
  assert.equal((await call('video')).isError, true)
  assert.equal((await post('/poll')).data.command, null)
})

test('reject symbolic links for the private directory or device', async t => {
  const home = temporaryHome(t)
  symlinkSync(home, join(home, '.safari-qa'))
  await assert.rejects(startBridge({ home, port: 0 }), /Unsafe pairing directory/)
  const second = temporaryHome(t)
  const { close, directory } = await fixture(t, 10000, second)
  close()
  symlinkSync(second, join(directory, 'device.json'))
  await assert.rejects(startBridge({ home: second, port: 0 }), /Unsafe device file/)
})

test('fill validates arguments, never echoes data and cannot grant approval', async t => {
  const { call, post, pair, directory } = await fixture(t)
  await pair()
  const selector = '#field'
  for (const args of [{ selector }, { selector, text: null }, { selector, text: 3 },
    { selector, text: '\0' }, { selector, text: 'x'.repeat(2001) },
    { selector, text: '', approved: true }, { text: 'x' }]) {
    assert.ok((await call('fill', args)).isError)
  }
  assert.ok((await call('approve')).isError)
  assert.ok((await call('approval')).isError)
  assert.equal((await post('/poll')).data.command, null)
  const sample = 'test-only-value'
  const approval = { approvalRequired: true, expiresAt: Date.now() + 30000 }
  for (const [value, outcome, expected] of [
    ['', { result: { ok: true } }, { ok: true }],
    ['x'.repeat(2000), { result: approval }, approval],
    [sample, { result: { ok: true, value: sample } }, { error: 'execution_failed' }],
    [sample, { result: { ...approval, label: sample } }, { error: 'execution_failed' }],
    [sample, { error: sample }, { error: 'Safari rejected or failed the command' }],
    ...['approval_pending', 'approval_invalid', 'unsafe_fill', 'unsafe_link', 'foreground_required'].map(error =>
      [sample, { error }, { error }]),
  ]) {
    const response = call('fill', { selector, text: value })
    const { command } = (await post('/poll')).data
    assert.equal(command.action, 'fill')
    assert.ok(command.args.text === value && command.args.selector === selector)
    assert.equal((await post('/result', { id: command.id, ...outcome })).status, 200)
    const result = await response
    assert.ok(!JSON.stringify(result).includes(sample))
    assert.deepEqual(JSON.parse(result.content[0].text), expected)
    assert.equal((await post('/poll')).data.command, null)
  }
  assert.ok(!readFileSync(join(directory, 'device.json'), 'utf8').includes(sample))
})

test('approval preflight checks a live bearer without taking work or refreshing heartbeat', async t => {
  const { post, pair, call, advance } = await fixture(t)
  assert.equal((await post('/check')).status, 401)
  const { token } = await pair()
  assert.equal((await post('/check', { approve: true })).status, 400)
  assert.equal((await post('/check', {}, other)).status, 403)
  const pending = call('click', { selector: 'item:1' })
  assert.deepEqual((await post('/check')).data, { ok: true })
  const { id } = (await post('/poll')).data.command
  const result = { approvalRequired: true, expiresAt: Date.now() + 30000 }
  assert.equal((await post('/result', { id, result })).status, 200)
  assert.deepEqual(JSON.parse((await pending).content[0].text), result)
  advance(14000)
  assert.equal((await post('/check')).status, 200)
  advance(1000)
  assert.equal((await post('/check')).status, 401)
  await pair()
  assert.equal((await post('/check', {}, { Authorization: 'Bearer ' + token })).status, 401)
  await call('disconnect')
  assert.equal((await post('/check')).status, 401)
})

test('hover and key accept only their closed schemas and report simulated actions', async t => {
  const { call, rpc, post, pair } = await fixture(t)
  await pair()
  const { tools } = (await rpc('tools/list')).result
  const schema = name => tools.find(tool => tool.name === 'safari_' + name).inputSchema
  assert.deepEqual(schema('key').properties.key.enum, ['Tab', 'Shift+Tab', 'Enter'])
  assert.deepEqual(schema('key').required, ['key'])
  assert.deepEqual(schema('hover').required, ['selector'])
  for (const [action, args] of [
    ['key', { key: 'Escape' }], ['key', { key: 'a' }], ['key', { key: ['Tab'] }],
    ['key', { key: 'Enter', approved: true }], ['key', { selector: 'Tab' }],
    ['hover', { selector: ' ' }], ['hover', { selector: 'none', background: true }],
  ]) assert.ok((await call(action, args)).isError)
  assert.equal((await post('/poll')).data.command, null)

  async function run(action, args, outcome) {
    const response = call(action, args)
    const { command } = (await post('/poll')).data
    assert.equal(command.action, action)
    assert.deepEqual(command.args, args)
    assert.equal((await post('/result', { id: command.id, ...outcome })).status, 200)
    return JSON.parse((await response).content[0].text)
  }
  for (const [action, args, mode] of [
    ['key', { key: 'Tab' }, 'focus'], ['key', { key: 'Shift+Tab' }, 'focus'],
    ['key', { key: 'Enter' }, 'click'], ['hover', { selector: 'none' }, 'pointer-events'],
  ]) {
    const result = { ok: true, simulated: true, mode }
    assert.deepEqual(await run(action, args, { result }), result)
  }
  const approval = { approvalRequired: true, expiresAt: Date.now() + 30000 }
  assert.deepEqual(await run('key', { key: 'Enter' }, { result: approval }), approval)
  for (const result of [approval, { ok: true }, { ok: true, simulated: true, mode: 'click' }])
    assert.deepEqual(await run('key', { key: 'Tab' }, { result }), { error: 'execution_failed' })
  for (const error of ['invalid_key', 'unsafe_key', 'no_focus_target'])
    assert.deepEqual(await run('key', { key: 'Enter' }, { error }), { error })
  assert.deepEqual(await run('hover', { selector: 'item:1' }, { error: 'unsafe_hover' }),
    { error: 'unsafe_hover' })
})

test('diagnostics only accepts bounded, classified events and never echoes arbitrary data', async t => {
  const { call, rpc, post, pair } = await fixture(t)
  const { tools } = (await rpc('tools/list')).result
  const operations = ['start', 'read', 'stop', 'clear']
  assert.deepEqual(tools.find(tool => tool.name === 'safari_diagnostics').inputSchema, {
    type: 'object', additionalProperties: false, required: ['operation'],
    properties: { operation: { type: 'string', enum: operations } },
  })
  await pair()
  for (const args of [undefined, null, {}, { operation: 'debug' }, { operation: ['read'] },
    { operation: 'read', diagnostics: true }])
    assert.ok((await call('diagnostics', args)).isError)
  assert.equal((await post('/poll')).data.command, null)

  async function run(operation, outcome, expected, status = 200) {
    const reply = call('diagnostics', { operation })
    const { command } = (await post('/poll')).data
    assert.equal(command.action, 'diagnostics')
    assert.deepEqual(command.args, { operation })
    assert.equal((await post('/result', { id: command.id, ...outcome })).status, status)
    const response = await reply
    assert.equal(response.isError, !!expected.error)
    assert.deepEqual(JSON.parse(response.content[0].text), expected)
  }
  const event = { kind: 'resource', at: 0, category: 'fetch', status: 599, duration: 86400000 }
  const events = Array(98).fill(event).concat(
    { ...event, at: 86400000, status: 100, duration: 0 },
    { kind: 'console_error', at: 5, category: 'hydration', status: null, duration: null })
  for (const operation of operations) {
    const result = { active: operation === 'start' || operation === 'read', events: operation === 'read' ? events : [] }
    await run(operation, { result }, result)
  }
  const invalid = { error: 'diagnostics_invalid' }
  for (const result of [null, [], { active: true }, { active: 1, events: [] },
    { active: false, events: {} }, { active: true, events, url: 'private' },
    { active: true, events: [...events, event] }])
    await run('read', { result }, invalid)
  for (const bad of [null, {}, { ...event, message: 'private' }, { ...event, kind: 'log' },
    { ...event, category: 'private' }, { ...event, status: 99 }, { ...event, status: 600 },
    { ...event, status: 200.5 }, { ...event, status: '200' }, { ...event, at: null },
    { ...event, at: -1 }, { ...event, at: 86400001 }, { ...event, at: 0.5 },
    { ...event, duration: -1 }, { ...event, duration: 86400001 }, { ...event, duration: 1.5 }])
    await run('read', { result: { active: true, events: [event, bad] } }, invalid)
  await run('read', { result: { active: false, events: [] }, extra: 'private' }, invalid, 400)
  for (const error of ['diagnostics_not_allowed', 'diagnostics_unavailable', 'diagnostics_invalid',
    'tab_changed', 'foreground_required']) await run('start', { error }, { error })
  await run('read', { error: 'private' }, { error: 'Safari rejected or failed the command' })
})

test('recording never starts via MCP, accepts only bounded MOV samples and writes user-only files', async t => {
  const { call, pair, post, directory } = await fixture(t)
  await pair()
  assert.ok((await call('recording', { operation: 'start' })).isError)
  assert.ok((await call('recording', { operation: 'save', path: '/other' })).isError)
  async function relay(operation, result) {
    const response = call('recording', { operation })
    const { command } = (await post('/poll')).data
    assert.deepEqual(command.args, { operation })
    await post('/result', { id: command.id, result })
    return response
  }
  const data = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABKAAEAAAAAAAAAAAAAAAAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAEAAQAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AAA//2Q=='
  const frames = [{ data, at: 0 }, { data, at: 540 }]
  assert.ok((await relay('status', { frames })).isError)
  assert.ok((await relay('status', { active: true, frames: 3, raw: 'x' })).isError)
  assert.ok(!(await relay('stop', { active: false, frames: 2 })).isError)
  for (const invalid of [[], new Array(21).fill(frames[0]), [{ at: 0, data: 'bad' }], [...frames].reverse(),
    [{ at: 10000, data }], [{ at: 5, data, raw: 'x' }], [{ at: 2, data: data + ' ' }]]) {
    assert.ok((await relay('save', { frames: invalid })).isError)
  }
  const saved = await relay('save', { frames })
  const info = JSON.parse(saved.content[0].text)
  assert.equal(info.frames, 2)
  assert.ok(info.path.startsWith(directory + '/clip-') && info.path.endsWith('.mov'))
  assert.equal(statSync(info.path).mode & 0o777, 0o600)
  assert.equal(readFileSync(info.path).toString('ascii', 4, 12), 'ftypqt  ')
  assert.ok(!saved.content[0].text.includes(data))
})

test('only a signed canonical site is reported and an approval change cancels queued commands', async t => {
  const { post, pair, status, call } = await fixture(t)
  const { key } = await pair()
  const origin = 'https://demo.example:8443'
  const first = '00000000-1111-4222-9333-444444444444'
  const second = '00000000-1111-4222-9333-555555555555'
  async function connect(approvalId, site, signedSite = site) {
    const { nonce } = (await post('/challenge')).data
    const proof = createHmac('sha256', key).update(['connect', nonce, approvalId, signedSite].join(':')).digest('hex')
    return post('/connect', { nonce, proof, approvalId, site })
  }
  for (const site of ['http://demo.example', 'file:///tmp', origin + '/path', 'https://user@demo.example',
    'https://*.example', 'http://127.0.0.1:47831', origin + '?x=1']) {
    assert.equal((await connect(first, site)).status, 400)
  }
  assert.equal((await connect(first, origin, 'https://another.example')).status, 403)
  assert.equal((await status()).origin, 'http://localhost:3000')
  assert.equal((await connect(first, origin)).status, 200)
  assert.equal((await status()).origin, origin)
  const pending = call('inspect')
  const next = await connect(second, origin)
  assert.equal(next.status, 200)
  assert.equal((await pending).isError, true)
  assert.equal((await post('/poll', {}, { Authorization: 'Bearer ' + next.data.token })).data.command, null)
})
