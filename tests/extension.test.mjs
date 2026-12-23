import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac, webcrypto } from "node:crypto";
import vm from "node:vm";

const source = file => readFileSync(new URL("../extension/" + file, import.meta.url), "utf8");
const href = "http://localhost:3000/en";
const page = vm.createContext({ URL });
vm.runInContext(source("page.js"), page);

test("origin includes port and protected routes are rejected", () => {
  assert.equal(page.checkLocation(href), true);
  assert.equal(page.checkLocation(href + "/author"), true);
  for (const url of ["https://localhost:3000", "http://localhost:3001", "http://localhost.evil:3000",
    "http://user@localhost:3000", href + "/register", href + "/%6cogin", href + "#/checkout", href + "?token=123"])
    assert.equal(page.checkLocation(url), false);
});

test("only safe controls can be clicked and inspect does not return page text", () => {
  let clicks = 0;
  class HTMLElement {}
  const button = Object.assign(new HTMLElement(), {
    innerText: "Next", matches: () => true, closest: () => null, getAttribute: () => null,
    getClientRects: () => [1], hasAttribute: () => false, getBoundingClientRect: () => ({ width: 20, height: 20 }),
    contains: () => true, checkVisibility: () => true, click: () => clicks++
  });
  const document = {
    title: "private title", visibilityState: "visible", documentElement: {},
    querySelector: () => null, elementFromPoint: () => button,
    querySelectorAll: css => css.startsWith("button") ? [button] : []
  };
  const window = {};
  window.top = window;
  Object.assign(page, { window, document, HTMLElement, location: new URL(href),
    innerWidth: 800, innerHeight: 600, scrollY: 0 });
  const run = (action, selector = "button") => page.runOnPage(action, selector, href);
  assert.equal(run("click").result.ok, true);
  assert.equal(run("click", "input[value^=a]").error, "unsafe_selector");
  button.innerText = "Buy";
  button.getAttribute = name => name === "data-testid" ? "Next" : null;
  assert.equal(run("click").error, "unsafe_click");
  assert.equal(clicks, 1);
  button.innerText = "Next";
  assert.equal(run("click", "label:Next").result.ok, true);
  assert.equal(clicks, 2);
  let scrolled = false;
  button.scrollIntoView = () => scrolled = true;
  assert.equal(run("scroll", "item:1").result.ok, true);
  assert.equal(scrolled, true);
  assert.equal(run("scroll", "item:2").error, "missing_item");
  assert.equal(run("click", "item:1").error, "unsafe_selector");
  assert.equal(run("click", "label:Buy").error, "expected_one_match");
  document.querySelectorAll = () => [{getClientRects: () => []}];
  assert.equal(run("guard").ok, true);
  document.querySelectorAll = () => [button];
  assert.equal(run("guard").blocked, true);
  document.querySelectorAll = () => [];
  assert.doesNotMatch(JSON.stringify(run("inspect")), /Buy|private/);
  document.querySelector = () => ({});
  assert.equal(run("guard").blocked, true);
});

const code = "a".repeat(64);
const hmac = (key, message) => createHmac("sha256", key).update(message).digest("hex");
const initial = hmac(code, "safari-qa-device-v1");
const key = hmac(initial, "device:" + "b".repeat(64));

function harness(local = {}, memory = {}, flags = {}) {
  const event = () => ({ addListener(fn) { this.emit = fn; } });
  const runtime = { id: "qa", getURL: file => "safari-web-extension://qa/" + file, onMessage: event() };
  const tab = { id: 1, windowId: 2, active: true, status: "complete", url: href };
  const win = { id: 2, focused: true };
  const tabs = {
    onRemoved: event(), onActivated: event(), onUpdated: event(),
    get: async () => tab, query: async () => [tab],
    captureVisibleTab: async () => "data:image/jpeg;base64,/9j/"
  };
  const calls = [];
  const area = data => ({
    get: async name => ({ [name]: data[name] }),
    set: async values => {
      if (flags.writing) await flags.writing();
      Object.assign(data, values);
    },
    remove: async name => delete data[name]
  });
  const alarms = { create() {}, clear() {}, onAlarm: event() };
  const storage = { local: area(local), session: memory && area(memory) };
  let timer;
  const firstPoll = Promise.withResolvers();
  const ctx = vm.createContext({
    URL, AbortSignal, crypto: webcrypto, TextEncoder,
    setTimeout(fn, delay) { timer = { fn, delay }; firstPoll.resolve(); }, clearTimeout() { timer = null; },
    browser: { runtime, tabs, storage, alarms,
      windows: { getLastFocused: async () => win, onFocusChanged: event() },
      scripting: { executeScript: async () => [{ result: flags.blocked ? { blocked: true } : { ok: true } }] } },
    fetch: async (url, options) => {
      calls.push(url);
      if (flags.offline) throw new Error("offline");
      const action = new URL(url).pathname.slice(1);
      const nonce = "b".repeat(64);
      const token = "c".repeat(64);
      const expiresAt = Date.now() + 900000;
      const ok = body => ({ ok: true, json: async () => body });
      if (action === "challenge") return ok({ nonce });
      if (action === "connect" || action === "forget") {
        const body = JSON.parse(options.body);
        const authKey = local.deviceKey || action === "forget" ? key : initial;
        if (flags.stale) return { ok: false, status: 403, json: async () => ({}) };
        if (flags.denied || body.nonce !== nonce || body.proof !== hmac(authKey, action + ":" + nonce))
          return { ok: false, status: 403, json: async () => ({ error: "credential_rejected" }) };
        if (action === "forget") return ok({ ok: true });
        if (flags.pause) await flags.pause();
        const proof = flags.invalid ? nonce : hmac(authKey, "session:" + nonce + ":" + token + ":" + expiresAt);
        return ok({ token, expiresAt, proof });
      }
      if (flags.unauthorized) return { ok: false, status: 401 };
      return ok({ command: null });
    }
  });
  vm.runInContext(source("page.js") + "\n" + source("background.js"), ctx);
  const send = (type, fields, url = runtime.getURL("popup.html")) =>
    runtime.onMessage.emit({ type, ...fields }, { id: "qa", url });
  const pair = (url, capture = false) => send("pair", { code, capture }, url);
  const capture = () => vm.runInContext('execute(session, { action: "screenshot" })', ctx);
  const tick = () => timer.fn();
  const renew = () => vm.runInContext("session.expiresAt = Date.now() + 1000; poll(session)", ctx);
  return { pair, capture, tabs, calls, win, send, tick, renew, settled: firstPoll.promise, delay: () => timer?.delay };
}

test("web messages ignored, navigation out of scope revokes session", async () => {
  const { pair, tabs, calls } = harness();
  assert.equal(await pair(href), undefined);
  assert.equal(calls.length, 0);
  assert.equal((await pair()).connected, true);
  await tabs.onUpdated.emit(1, { url: href + "/login" });
  assert.match(calls.at(-1), /\/revoke$/);
});

test("capture requires foreground window and rejects even a switch back during capture", async () => {
  const { pair, capture, tabs, win } = harness();
  await pair(undefined, true);
  assert.equal((await capture()).result.data, "/9j/");
  win.focused = false;
  assert.equal((await capture()).error, "tab_not_ready");
  win.focused = true;
  tabs.captureVisibleTab = async () => {
    tabs.onActivated.emit({ windowId: 2, tabId: 3 });
    tabs.onActivated.emit({ windowId: 2, tabId: 1 });
    return "data:image/jpeg;base64,/9j/";
  };
  assert.equal((await capture()).error, "tab_changed");
});

test("screen capture is opt-in for each pairing", async () => {
  const { pair, capture } = harness();
  await pair();
  assert.equal((await capture()).error, "capture_not_allowed");
});

test("only a derived credential persists, restored approval renews and restart needs a new approval", async () => {
  const local = {}, memory = {};
  const first = harness(local, memory);
  await first.pair(undefined, true);
  assert.deepEqual(local, { deviceKey: key });
  assert.deepEqual(JSON.parse(JSON.stringify(memory)), { approval: { id: 1, windowId: 2, capture: true } });
  const restored = harness(local, memory);
  await restored.settled;
  assert.equal((await restored.send("status")).connected, true);
  await restored.renew();
  assert.equal(restored.calls.filter(url => url.endsWith("/connect")).length, 2);
  await restored.tabs.onRemoved.emit(1);
  assert.deepEqual(memory, {});
  assert.deepEqual(local, { deviceKey: key });
  const restart = harness(local, null);
  assert.equal((await restart.send("status")).approved, false);
  assert.equal((await restart.send("pair")).connected, true);
  assert.equal((await restart.capture()).error, "capture_not_allowed");
  await restart.send("disconnect");
  assert.deepEqual(local, {});
  assert.match(restart.calls.at(-1), /\/forget$/);
});

test("wrong credentials or an invalid server proof cannot grant approval", async () => {
  const local = {}, memory = {};
  const client = harness(local, memory, { invalid: true });
  assert.equal((await client.pair()).trusted, false);
  assert.equal((await client.send("pair", { code: "e".repeat(64) })).trusted, false);
  assert.deepEqual(local, {});
  assert.deepEqual(memory, {});
  assert.equal(client.calls.some(url => url.endsWith("/poll")), false);
});

test("network failure backs off, retries, and explicit denial drops trust", async () => {
  const flags = {}, local = {}, memory = {};
  const client = harness(local, memory, flags);
  await client.pair();
  await client.settled;
  flags.offline = true;
  await client.tick();
  assert.equal((await client.send("status")).connected, false);
  assert.equal(client.delay(), 1000);
  for (let i = 0; i < 6; i++) await client.tick();
  assert.equal(client.delay(), 30000);
  flags.offline = false;
  await client.tick();
  assert.equal((await client.send("status")).connected, true);
  flags.unauthorized = true;
  await client.tick();
  assert.equal((await client.send("status")).trusted, true);
  flags.stale = true;
  await client.tick();
  assert.equal((await client.send("status")).trusted, true);
  flags.stale = false;
  flags.denied = true;
  await client.tick();
  assert.deepEqual(local, {});
  assert.deepEqual(memory, {});
});

test("forget during renewal cannot restore approval, including after a late response", async () => {
  const flags = {}, local = {}, memory = {};
  const client = harness(local, memory, flags);
  await client.pair();
  await client.settled;
  const arrived = Promise.withResolvers(), resume = Promise.withResolvers();
  flags.pause = () => { arrived.resolve(); return resume.promise; };
  const pending = client.renew();
  await arrived.promise;
  await client.send("disconnect");
  resume.resolve();
  await pending;
  assert.equal((await client.send("status")).connected, false);
  assert.deepEqual(local, {});
  assert.deepEqual(memory, {});
  assert.equal(client.delay(), undefined);
});

test("blocked screen releases only the tab; offline deletion warns about the server", async () => {
  const flags = {}, local = {}, memory = {};
  const client = harness(local, memory, flags);
  await client.pair(undefined, true);
  flags.blocked = true;
  await assert.rejects(client.capture(), /unsafe_tab/);
  await client.send("release");
  assert.deepEqual(memory, {});
  assert.deepEqual(local, { deviceKey: key });
  flags.offline = true;
  assert.match((await client.send("disconnect")).error, /safari_disconnect/);
  assert.deepEqual(local, {});
});

test("disconnect wins over an unfinished storage write", { timeout: 2000 }, async () => {
  const local = {}, memory = {};
  const arrived = Promise.withResolvers(), resume = Promise.withResolvers();
  const client = harness(local, memory, {
    writing: () => { arrived.resolve(); return resume.promise; }
  });
  const approval = client.pair();
  await arrived.promise;
  const deletion = client.send("disconnect");
  assert.equal((await client.send("status")).trusted, false);
  resume.resolve();
  await Promise.all([approval, deletion]);
  assert.deepEqual(local, {});
  assert.deepEqual(memory, {});
  assert.equal(client.calls.some(url => url.endsWith("/poll")), false);
});
