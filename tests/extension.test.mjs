import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac, webcrypto } from "node:crypto";
import vm from "node:vm";

const source = file => readFileSync(new URL("../extension/" + file, import.meta.url), "utf8");
const href = "http://localhost:3000/en";
const defaultOrigin = new URL(href).origin;
const page = vm.createContext({ URL });
vm.runInContext(source("page.js"), page);

test("origin includes port and protected routes are rejected", () => {
  assert.equal(page.checkLocation(href), true);
  assert.equal(page.checkLocation(href + "/author"), true);
  for (const url of ["https://localhost:3000", "http://localhost:3001", "http://localhost.evil:3000",
    "http://user@localhost:3000", href + "/register", href + "/%6cogin", href + "#/checkout", href + "?token=123"])
    assert.equal(page.checkLocation(url), false);
});

test("selectors cannot probe input values or expose arbitrary page text", async () => {
  const { pageFixture } = await import("./page-fixture.mjs");
  const dom = pageFixture(href);
  Object.assign(page, dom.globals);
  const run = (action, selector = "button") => page.runOnPage(action, selector, href);
  assert.equal(run("click").result.ok, true);
  assert.equal(run("click", "input[value^=a]").error, "unsafe_selector");
  dom.button.innerText = "Buy";
  assert.equal(run("click").error, "approval_required");
  assert.equal(dom.button.clicks, 1);
  dom.button.innerText = "Next";
  assert.equal(run("click", "label:Next").result.ok, true);
  assert.equal(run("scroll", "item:1").result.ok, true);
  assert.equal(dom.button.scrolled, true);
  assert.equal(run("scroll", "item:2").error, "missing_item");
  assert.equal(run("click", "item:1").result.ok, true);
  assert.equal(run("click", "label:Buy").error, "expected_one_match");
  assert.doesNotMatch(JSON.stringify(run("inspect")), /Private/);
  dom.globals.document.querySelector = () => ({});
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
  const calls = [], injections = [], main = [];
  let active = false;
  const windows = { getLastFocused: async () => win, onFocusChanged: event(), WINDOW_ID_NONE: -1 };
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
      windows,
      scripting: { executeScript: async ({ args, func, world, target }) => {
        if (world === "MAIN") {
          main.push(Array.from(args));
          assert.equal(target.tabId, 1);
          assert.equal(func.name, "runDiagnostics");
          if (flags.main) return [{ result: await flags.main(args[0]) }];
          if (args[0] === "start") active = true;
          if (args[0] === "stop") active = false;
          return [{ result: { active, events: [] } }];
        }
        injections.push(args);
        if (flags.blocked) return [{ result: { blocked: true } }];
        if (flags.hidden && !args[5]) return [{ result: { error: "foreground_required" } }];
        if (args[0] === "approve" && flags.targetChanged)
          return [{ result: { error: "approval_invalid" } }];
        if (args[0] === "hover" || (args[0] === "key" && (args[1] !== "Enter" || !flags.risky)))
          return [{ result: { result: { ok: true, simulated: true } } }];
        if (args[0] === "key" || ((args[0] === "click" || args[0] === "fill") && args[1] !== "#safe"))
          return [{ result: { approval: { label: "변경", reason: "계정 변경" } } }];
        if (args[0] === "captureGuard" && flags.hasInput)
          return [{ result: { error: "capture_not_allowed" } }];
        return [{ result: ["guard", "captureGuard"].includes(args[0]) ? { ok: true } : { result: { ok: true } } }];
      } } },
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
        const scope = action === "connect" ? ":" + body.approvalId + ":" + body.site : "";
        if (flags.denied || body.nonce !== nonce || body.proof !== hmac(authKey, action + ":" + nonce + scope))
          return { ok: false, status: 403, json: async () => ({ error: "credential_rejected" }) };
        if (action === "forget") return ok({ ok: true });
        if (flags.pause) await flags.pause();
        const proof = flags.invalid ? nonce : hmac(authKey, "session:" + nonce + ":" + token + ":" + expiresAt + scope);
        return ok({ token, expiresAt, proof });
      }
      if (flags.unauthorized) return { ok: false, status: 401 };
      if (action === "check") {
        assert.equal(options.headers.Authorization, "Bearer " + token);
        if (flags.check) await flags.check();
        return ok({ ok: true });
      }
      return ok({ command: null });
    }
  });
  vm.runInContext(JSON.parse(source("manifest.json")).background.scripts.map(source).join("\n"), ctx);
  const send = (type, fields, url = runtime.getURL("popup.html")) =>
    runtime.onMessage.emit({ type, ...(type === "pair" ? { tabId: tab.id, origin: new URL(tab.url).origin } : {}), ...fields }, { id: "qa", url });
  const pair = (url, capture = false) => send("pair", { code, capture }, url);
  const capture = () => vm.runInContext('execute(session, { action: "screenshot" })', ctx);
  const tick = () => timer.fn();
  const renew = () => vm.runInContext("session.expiresAt = Date.now() + 1000; poll(session)", ctx);
  const execute = (action, args) => vm.runInContext("execute", ctx)(vm.runInContext("session", ctx), { action, args });
  const expire = () => vm.runInContext("session.pending.expiresAt = Date.now()", ctx);
  const suspend = () => vm.runInContext("session.lastContact = Date.now() - 20000", ctx);
  const age = () => vm.runInContext("session.recording.last -= 11000", ctx);
  const diagnose = operation => execute("diagnostics", { operation });
  return { main, age, diagnose, suspend, execute, expire, injections, windows, tab, pair, capture, tabs, calls, win, send, tick, renew, settled: firstPoll.promise, delay: () => timer?.delay };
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

test("capture checks for populated inputs before and after taking the image", async () => {
  const flags = { hasInput: true };
  const { pair, capture, tabs } = harness({}, {}, flags);
  await pair(undefined, true);
  let count = 0;
  tabs.captureVisibleTab = async () => {
    count++;
    flags.hasInput = true;
    return "data:image/jpeg;base64,/9j/";
  };
  assert.equal((await capture()).error, "capture_not_allowed");
  assert.equal(count, 0);
  flags.hasInput = false;
  assert.equal((await capture()).error, "capture_not_allowed");
  assert.equal(count, 1);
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
  assert.deepEqual(JSON.parse(JSON.stringify(memory)), { approval: { id: 1, windowId: 2, origin: defaultOrigin, approvalId: memory.approval.approvalId, capture: true, background: false, diagnostics: false } });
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

async function requestApproval(flags = {}) {
  const client = harness({}, {}, flags);
  await client.pair();
  await client.settled;
  const { result } = await client.execute("fill", { selector: "#target", text: "private text" });
  assert.deepEqual(Object.keys(result).sort(), ["approvalRequired", "expiresAt"]);
  assert.equal(result.approvalRequired, true);
  assert.ok(result.expiresAt > Date.now() && result.expiresAt <= Date.now() + 45000);
  const { pending } = await client.send("status");
  assert.equal(pending.action, "fill");
  assert.equal(pending.label, "변경");
  assert.deepEqual(Object.keys(pending).sort(), ["action", "expiresAt", "label", "reason", "tabId", "ticket"]);
  assert.deepEqual(Array.from(client.injections.at(-1)), ["fill", "#target", href, "private text", pending.ticket, false, defaultOrigin]);
  return { ...client, ticket: pending.ticket, approvals: () => client.injections.filter(args => args[0] === "approve") };
}

test("only the popup can consume a ticket once, and reads remain available while waiting", async () => {
  const { execute, ticket, send, approvals, windows } = await requestApproval();
  for (const action of ["click", "fill", "scroll", "hover", "key"])
    assert.equal((await execute(action, { key: "Tab" })).error, "approval_pending");
  for (const action of ["inspect", "video"]) assert.ok((await execute(action)).result.ok);
  assert.equal((await execute("approve", { ticket })).error, "invalid_action");
  assert.equal(await send("approve", { ticket }, href), undefined);
  assert.equal((await send("approve", { ticket: "wrong" })).decision, "invalid");
  windows.onFocusChanged.emit(-1);
  windows.onFocusChanged.emit(2);
  const results = await Promise.all([send("approve", { ticket }), send("approve", { ticket })]);
  assert.deepEqual(results.map(r => r.decision).sort(), ["approved", "invalid"]);
  assert.equal((await send("approve", { ticket })).decision, "invalid");
  assert.equal(approvals().length, 1);
  assert.deepEqual(Array.from(approvals()[0]), ["approve", "", href, "", ticket, false, defaultOrigin]);
});

test("reject, expiry, lost access and tab or window changes prevent later execution", async () => {
  for (const invalidate of [
    async c => assert.equal((await c.send("reject", { ticket: c.ticket })).decision, "rejected"),
    c => c.expire(), c => c.send("release"), c => c.send("disconnect"), c => c.renew(),
    c => c.tabs.onUpdated.emit(1, { status: "loading" }),
    c => c.tabs.onUpdated.emit(1, { url: href + "/other" }),
    c => c.tabs.onActivated.emit({ windowId: 2, tabId: 4 }),
    c => c.windows.onFocusChanged.emit(3),
    c => { c.tab.active = false; }, c => { c.tab.url += "/other"; },
    (c, flags) => { flags.unauthorized = true; },
    (c, flags) => { flags.offline = true; return c.tick(); }
  ]) {
    const flags = {};
    const c = await requestApproval(flags);
    await invalidate(c, flags);
    const result = await c.send("approve", { ticket: c.ticket });
    assert.notEqual(result.decision, "approved", String(invalidate));
    assert.equal(result.pending, undefined);
    assert.equal(c.approvals().length, 0);
  }
});

test("a switch or rejection during server validation cancels the in-flight approval", async () => {
  for (const cancel of [c => c.tabs.onUpdated.emit(1, { status: "loading" }),
    c => c.send("reject", { ticket: c.ticket }), c => c.send("release"), c => c.expire()]) {
    const arrived = Promise.withResolvers(), resume = Promise.withResolvers();
    const c = await requestApproval({ check: () => { arrived.resolve(); return resume.promise; } });
    const decision = c.send("approve", { ticket: c.ticket });
    await arrived.promise;
    await cancel(c);
    resume.resolve();
    assert.notEqual((await decision).decision, "approved");
    assert.equal(c.approvals().length, 0);
  }
});

test("background access is off by default and cannot authorize a hidden tab initially", async () => {
  for (const state of ["inactive", "unfocused"]) {
    const c = harness();
    const hide = value => {
      if (state === "inactive") c.tab.active = !value;
      else c.win.focused = !value;
    };
    hide(true);
    assert.equal((await c.send("pair", { code, background: true })).approved, false);
    assert.equal(c.injections.length, 0);
    hide(false);
    assert.equal((await c.pair()).background, false);
    hide(true);
    for (const action of ["inspect", "video", "scroll", "click", "fill"])
      assert.equal((await c.execute(action)).error, "tab_not_ready");
    assert.ok(c.injections.every(args => args[0] === "guard" && args[5] === false));
  }
});

test("background opt-in permits ordinary actions but never capture or risky requests", async () => {
  const c = harness();
  const status = await c.send("pair", { code, background: true, capture: true });
  assert.equal(status.background, true);
  assert.ok(c.injections.every(args => args[5] === false));
  for (const [active, focused] of [[false, true], [true, false], [false, false]]) {
    c.tab.active = active;
    c.win.focused = focused;
    for (const action of ["inspect", "video", "scroll", "click", "fill"]) {
      assert.ok((await c.execute(action, { selector: "#safe", text: "example" })).result.ok);
      assert.equal(c.injections.at(-1)[5], true);
    }
    assert.equal((await c.execute("click", { selector: "#risk" })).error, "foreground_required");
    assert.equal(c.injections.at(-1)[4], "");
    assert.equal((await c.send("status")).pending, undefined);
    assert.equal((await c.capture()).error, "tab_not_ready");
    assert.equal(c.tab.active, active);
    assert.equal(c.win.focused, focused);
  }
  c.tab.active = c.win.focused = true;
  assert.ok((await c.capture()).result.data);
  assert.ok(c.injections.filter(args => args[0] === "captureGuard").every(args => args[5] === false));
  assert.ok((await c.execute("click", { selector: "#risk" })).result.approvalRequired);
  const { ticket } = (await c.send("status")).pending;
  c.tab.active = false;
  assert.equal((await c.send("approve", { ticket })).decision, "invalid");
  assert.equal(c.injections.some(args => args[0] === "approve"), false);
});

test("background opt-in survives hidden renewal and session restore, not release or a new pair", async () => {
  const local = {}, memory = {};
  const first = harness(local, memory);
  assert.equal((await first.send("pair", { code, background: true })).capture, false);
  await first.settled;
  assert.deepEqual(local, { deviceKey: key });
  assert.equal(memory.approval.background, true);
  const restored = harness(local, memory);
  restored.tab.active = restored.win.focused = false;
  await restored.settled;
  assert.ok((await restored.send("status")).connected);
  await restored.renew();
  assert.equal(restored.injections.length, 4);
  assert.ok(restored.injections.every(args => args[0] === "guard" && args[5] === true));
  assert.equal((await restored.send("release")).background, false);
  assert.deepEqual(memory, {});
  restored.tab.active = restored.win.focused = true;
  assert.equal((await restored.send("pair")).background, false);
});

test("a temporary visibility mismatch pauses execution without revoking the tab", async () => {
  const flags = {};
  const c = harness({}, {}, flags);
  await c.send("pair", { code, background: true });
  await c.settled;
  flags.hidden = true;
  assert.equal((await c.execute("inspect")).error, "foreground_required");
  await c.renew();
  assert.ok((await c.send("status")).approved);
  flags.hidden = false;
  await c.tick();
  assert.ok((await c.send("status")).connected);
  c.tab.windowId++;
  await assert.rejects(c.execute("inspect"), /unsafe_tab/);
  assert.equal((await c.send("status")).approved, false);
});

test("hover and key only run in the foreground, including with background access", async () => {
  for (const background of [false, true]) {
    const c = harness();
    await c.send("pair", { code, background });
    const before = c.injections.length;
    for (const [active, focused] of [[false, true], [true, false], [false, false]]) {
      c.tab.active = active;
      c.win.focused = focused;
      assert.equal((await c.execute("hover", { selector: "#menu" })).error, "foreground_required");
      assert.equal((await c.execute("key", { key: "Enter" })).error, "foreground_required");
    }
    assert.equal(c.injections.length, before);
    c.tab.active = c.win.focused = true;
    assert.equal((await c.execute("key", { key: "Escape" })).error, "invalid_key");
    assert.equal(c.injections.length, before);
    assert.ok((await c.execute("hover", { selector: "#menu" })).result.simulated);
    assert.deepEqual(Array.from(c.injections.at(-1)), ["hover", "#menu", href, "", "", false, defaultOrigin]);
    for (const key of ["Tab", "Shift+Tab", "Enter"]) {
      assert.ok((await c.execute("key", { key })).result.simulated);
      const args = Array.from(c.injections.at(-1));
      assert.equal(!!args[4], key === "Enter");
      assert.deepEqual(args, ["key", key, href, "", args[4], false, defaultOrigin]);
    }
  }
});

test("risky Enter uses the same single-use popup approval and never replays the key", async () => {
  for (const event of ["accept", "reject", "expire", "change", "switch"]) {
    const flags = { risky: true };
    const c = harness({}, {}, flags);
    await c.send("pair", { code, background: true });
    const { result } = await c.execute("key", { key: "Enter" });
    assert.deepEqual(Object.keys(result).sort(), ["approvalRequired", "expiresAt"]);
    assert.ok(result.approvalRequired);
    const { pending } = await c.send("status");
    assert.equal(pending.action, "key");
    assert.equal(pending.ticket, c.injections.at(-1)[4]);
    assert.deepEqual(Object.keys(pending).sort(), ["action", "expiresAt", "label", "reason", "tabId", "ticket"]);
    assert.equal((await c.execute("hover", { selector: "#menu" })).error, "approval_pending");
    assert.equal((await c.execute("key", { key: "Shift+Tab" })).error, "approval_pending");
    if (event === "expire") c.expire();
    if (event === "change") flags.targetChanged = true;
    if (event === "switch") c.windows.onFocusChanged.emit(3);
    const { ticket } = pending;
    const decision = await c.send(event === "reject" ? "reject" : "approve", { ticket });
    assert.equal(decision.decision, event === "accept" ? "approved" : event === "reject" ? "rejected" : "invalid");
    assert.equal((await c.send("approve", { ticket })).decision, "invalid");
    assert.equal(c.injections.filter(a => a[0] === "key").length, 1);
    assert.equal(c.injections.filter(a => a[0] === "approve").length, ["accept", "change"].includes(event) ? 1 : 0);
  }
});

test("popup status rechecks stale connections after the local server restarts", async () => {
  const flags = {};
  const c = harness({}, {}, flags);
  await c.pair();
  await c.settled;
  c.suspend();
  flags.unauthorized = true;
  const stale = await c.send("status");
  assert.equal(stale.connected, false);
  assert.equal(stale.trusted, true);
  assert.equal(stale.approved, true);
  flags.unauthorized = false;
  await c.tick();
  assert.equal((await c.send("status")).connected, true);
});

test("pairing failures use distinct popup codes without leaking exception details", async () => {
  const c = harness();
  c.tab.status = "loading";
  assert.equal((await c.pair()).error, "loading");
  c.tab.status = "complete";
  c.win.focused = false;
  assert.equal((await c.pair()).error, "not_ready");
  const blocked = harness({}, {}, { blocked: true });
  assert.equal((await blocked.pair()).error, "protected_screen");
  assert.equal((await harness({}, {}, { offline: true }).pair()).error, "connection_failed");
});

test("diagnostics are opt-in per approval and never restart with a restored session", async () => {
  const local = {}, memory = {};
  const c = harness(local, memory);
  assert.equal((await c.pair()).diagnostics, false);
  for (const operation of ["start", "read", "clear", "stop"])
    assert.equal((await c.diagnose(operation)).error, "diagnostics_not_allowed");
  await c.send("release");
  assert.equal((await c.send("pair", { diagnostics: true })).collecting, false);
  assert.equal((await c.diagnose("keepalive")).error, "diagnostics_invalid");
  assert.equal((await c.execute("diagnostics", { operation: "start", text: "private" })).error, "diagnostics_invalid");
  assert.deepEqual(c.main, []);
  assert.ok((await c.diagnose("start")).result.active);
  assert.deepEqual(c.main, [["stop", href, defaultOrigin], ["start", href, defaultOrigin]]);
  assert.ok((await c.send("status")).collecting);
  assert.deepEqual(local, { deviceKey: key });
  const restored = harness(local, memory);
  await restored.settled;
  assert.equal((await restored.send("status")).collecting, false);
  assert.equal((await restored.diagnose("read")).result.active, false);
  assert.deepEqual(restored.main, []);
  await restored.send("release");
  assert.equal((await restored.send("pair")).diagnostics, false);
});

test("diagnostic start always requires foreground, hidden reads and keepalive require opt-in", async () => {
  for (const background of [false, true]) {
    const c = harness();
    await c.send("pair", { code, diagnostics: true, background });
    await c.settled;
    c.tab.active = false;
    assert.equal((await c.diagnose("start")).error, "foreground_required");
    assert.deepEqual(c.main, []);
    c.tab.active = true;
    assert.ok((await c.diagnose("start")).result.active);
    await c.tick();
    assert.equal(c.main.length, 2);
    c.age();
    c.tab.active = false;
    await c.tabs.onActivated.emit({ windowId: 2, tabId: 3 });
    await c.tick();
    assert.deepEqual(c.main.at(-1), [background ? "keepalive" : "stop", href, defaultOrigin]);
    const read = await c.diagnose("read");
    if (background) assert.ok(read.result.active);
    else assert.equal(read.error, "foreground_required");
    assert.equal((await c.send("status")).collecting, background);
  }
});

test("release, disconnection, navigation and network loss discard the diagnostic buffer", async () => {
  for (const end of ["release", "disconnect", "navigate", "offline", "external"]) {
    const flags = {};
    const c = harness({}, {}, flags);
    await c.send("pair", { code, diagnostics: true, background: true });
    await c.settled;
    await c.diagnose("start");
    if (end === "offline") {
      flags.offline = true;
      await c.tick();
    } else if (end === "navigate" || end === "external") {
      c.tab.url = end === "navigate" ? href + "/other" : "https://example.org";
      await c.tabs.onUpdated.emit(1, { url: c.tab.url });
    } else await c.send(end);
    assert.equal((await c.send("status")).collecting, false);
    if (end === "external") assert.equal(c.main.length, 2);
    else assert.deepEqual(c.main.at(-1), ["stop", c.tab.url, defaultOrigin]);
  }
});

test("malformed MAIN responses and unavailable injection never leak data or break other commands", async () => {
  const flags = {};
  const c = harness({}, {}, flags);
  await c.send("pair", { code, diagnostics: true });
  const event = { kind: "resource", category: "image", at: 0, status: 404, duration: 4 };
  for (const events of [[{ ...event, url: "private" }], [{ ...event, kind: "private" }],
    [{ ...event, at: Infinity }], [{ ...event, status: 600 }], Array(101).fill(event)]) {
    await c.diagnose("start");
    flags.main = () => ({ active: true, events });
    assert.deepEqual(JSON.stringify(await c.diagnose("read")), '{"error":"diagnostics_invalid"}');
    delete flags.main;
  }
  flags.main = () => { throw new Error("private"); };
  assert.equal((await c.diagnose("start")).error, "diagnostics_unavailable");
  assert.ok((await c.execute("inspect")).result.ok);
});

test("a tab switch during a diagnostic read discards the response", async () => {
  const flags = {};
  const c = harness({}, {}, flags);
  await c.send("pair", { code, diagnostics: true });
  await c.diagnose("start");
  flags.main = async operation => {
    if (operation === "read") await c.tabs.onActivated.emit({ windowId: 2, tabId: 3 });
    return { active: operation === "read", events: [] };
  };
  assert.equal((await c.diagnose("read")).error, "tab_changed");
  assert.deepEqual(c.main.at(-1), ["stop", href, defaultOrigin]);
  assert.equal((await c.send("status")).collecting, false);
});

test("popup requires a fresh diagnostics choice and distinguishes permission from collection", async () => {
  assert.match(source("popup.html"), /<input id="diagnostics" type="checkbox" aria-describedby="diagnostic-info">/);
  const nodes = {};
  const element = selector => nodes[selector] ??= {
    checked: false, value: "", dataset: {}, addEventListener() {}, replaceChildren() {}, append() {}, setAttribute() {}
  };
  const requests = [];
  let status = {};
  const popup = vm.createContext({
    browser: { runtime: { sendMessage: async request => { requests.push(request); return { sites: ["http://localhost:3000"], currentOrigin: "http://localhost:3000", currentTabId: 1, ...status }; } } },
    document: { createElement: element, querySelector: element, querySelectorAll: () => [], body: { classList: { toggle() {} } } },
    setInterval() {}
  });
  vm.runInContext(source("popup.js"), popup);
  await popup.update("status");
  element("#diagnostics").checked = true;
  status = { approved: true, diagnostics: true };
  await popup.update("pair");
  assert.ok(requests.at(-1).diagnostics);
  assert.match(element("#message").textContent, /진단 허용 .*수집 안 함/);
  status.collecting = true;
  await popup.update("status");
  assert.match(element("#message").textContent, /진단 수집 중/);
  status = {};
  await popup.update("release");
  await popup.update("pair");
  assert.equal(requests.at(-1).diagnostics, false);
});

test("recording requires a fresh popup action and never follows background permission", async () => {
  const c = harness();
  const record = operation => c.execute("recording", { operation });
  assert.equal((await c.send("clipStart")).error, "clip_unavailable");
  await c.pair();
  await c.settled;
  assert.equal((await c.send("clipStart")).error, "clip_unavailable");
  await c.send("release");
  await c.send("pair", { capture: true, background: true });
  assert.equal((await record("start")).error, "invalid_action");
  assert.equal(await c.send("clipStart", {}, href), undefined);
  assert.equal((await record("status")).result.active, false);
  c.tab.active = false;
  assert.equal((await c.send("clipStart")).error, "clip_unavailable");
  c.tab.active = true;
  const state = await c.send("clipStart");
  assert.equal(state.clip.active, true);
  assert.equal(state.clip.frames, 1);
  assert.equal((await record("save")).error, "clip_unavailable");
  await c.tabs.onActivated.emit({ windowId: 2, tabId: 9 });
  assert.equal((await record("status")).result.active, false);
  assert.equal((await record("save")).result.frames.length, 1);
  assert.equal((await record("save")).error, "clip_unavailable");
});

test("recording discards in-flight frames even when the original tab is immediately restored", async () => {
  const c = harness();
  await c.pair(undefined, true);
  await c.settled;
  c.tabs.captureVisibleTab = async () => {
    await c.tabs.onActivated.emit({ windowId: 2, tabId: 8 });
    await c.tabs.onActivated.emit({ windowId: 2, tabId: 1 });
    return "data:image/jpeg;base64,/9j/2Q==";
  };
  assert.equal((await c.send("clipStart")).error, "clip_unavailable");
  assert.equal((await c.send("status")).clip.frames, 0);
});

test("recording stops on navigation, focus loss or a populated field and drops frames on revoke", async () => {
  for (const interrupt of [
    c => c.tabs.onUpdated.emit(1, { status: "loading" }),
    c => c.windows.onFocusChanged.emit(-1),
    c => c.send("clipStop"),
    c => c.execute("recording", { operation: "stop" }),
    (c, flags) => { flags.hasInput = true; return c.tick(); }
  ]) {
    const flags = {};
    const c = harness({}, {}, flags);
    await c.send("pair", { code, capture: true, background: true });
    await c.settled;
    assert.equal((await c.send("clipStart")).clip.active, true);
    await interrupt(c, flags);
    const { clip } = await c.send("status");
    assert.equal(clip.active, false);
    assert.equal(clip.frames, 1);
    assert.equal((await c.send("clipDiscard")).clip.frames, 0);
    flags.hasInput = false;
    assert.equal((await c.send("clipStart")).clip.active, true);
    assert.equal((await c.send("release")).clip.frames, 0);
  }
});

test("recording never takes a frame after a failed connection check or a concurrent release", async () => {
  for (const mode of ["offline", "release"]) {
    const flags = {};
    const c = harness({}, {}, flags);
    await c.pair(undefined, true);
    await c.settled;
    let captures = 0;
    c.tabs.captureVisibleTab = async () => { captures++; return "data:image/jpeg;base64,/9j/"; };
    if (mode === "offline") flags.offline = true;
    else flags.check = () => c.send("release");
    assert.equal((await c.send("clipStart")).error, "clip_unavailable");
    assert.equal(captures, 0);
    assert.equal((await c.send("status")).clip.frames, 0);
  }
});

test("site choices are exact, explicit, bounded and not granted to ordinary web messages", async () => {
  const local = {};
  const c = harness(local);
  const origin = "https://demo.example:8443";
  const request = { origin, tabId: 1 };
  const first = await c.send("status");
  assert.deepEqual([...first.sites], [defaultOrigin]);
  assert.equal(first.approvedOrigin, null);
  assert.equal(first.currentTabId, 1);
  assert.equal(first.currentOrigin, defaultOrigin);
  assert.equal((await c.send("allowSite", request)).error, "tab_changed");
  c.tab.url = origin + "/books?list=1";
  assert.equal((await c.pair()).error, "site_not_allowed");
  assert.equal(await c.send("allowSite", request, href), undefined);
  assert.equal((await c.send("allowSite", { ...request, tabId: 2 })).error, "tab_changed");
  assert.equal((await c.send("allowSite", { origin: c.tab.url, tabId: 1 })).error, "unsupported_tab");
  assert.equal((await c.send("allowSite", request)).approved, false);
  assert.deepEqual([...(await c.send("allowSite", request)).sites], [defaultOrigin, origin]);
  assert.deepEqual([...local.sites], [defaultOrigin, origin]);
  assert.equal((await c.send("pair", { code, tabId: 2 })).error, "tab_changed");
  assert.equal((await c.send("pair", { code, origin: defaultOrigin })).error, "tab_changed");
  assert.equal((await c.send("pair", { code, origin: undefined })).error, "tab_changed");
  assert.equal(c.injections.length, 0);
  assert.equal(c.calls.length, 0);
  for (const other of ["https://demo.example", "https://sub.demo.example:8443", "https://demo.example.evil:8443"]) {
    c.tab.url = other;
    assert.equal((await c.pair()).error, "site_not_allowed");
  }
  for (const invalid of ["http://public.example", "https://user@demo.example", "http://localhost:47831",
    "https://*.example", "https://demo.example/login", "file:///index.html", "blob:https://demo.example/uuid"]) {
    c.tab.url = invalid;
    assert.equal((await c.send("status")).currentOrigin, null);
  }
  for (const address of ["http://localhost:8081", "http://127.0.0.1:4000", "http://[::1]:4000", "https://demo.example:443"]) {
    c.tab.url = address;
    assert.equal((await c.send("status")).currentOrigin, new URL(address).origin);
  }
  const full = harness({ sites: Array.from({ length: 20 }, (_, i) => "https://" + i + ".example") });
  assert.equal((await full.send("allowSite", { origin: defaultOrigin, tabId: 1 })).error, "site_limit");
});

test("site removal from another tab drops capture and diagnostics, including on restart", async () => {
  const local = {}, memory = {};
  const c = harness(local, memory);
  await c.send("pair", { code, capture: true, diagnostics: true, background: true });
  await c.settled;
  await c.diagnose("start");
  assert.equal((await c.send("clipStart")).clip.frames, 1);
  c.tabs.query = async () => [{ ...c.tab, id: 2, url: "https://other.example/" }];
  const active = await c.send("status");
  assert.equal(active.currentOrigin, "https://other.example");
  assert.equal(active.approvedOrigin, defaultOrigin);
  assert.equal(active.approvedTabId, 1);
  const stale = structuredClone(memory);
  const removed = await c.send("removeSite", { origin: defaultOrigin });
  assert.equal(removed.sites.length, 0);
  assert.equal(removed.approved, false);
  assert.equal(removed.approvedOrigin, null);
  assert.equal(removed.collecting, false);
  assert.equal(removed.clip.frames, 0);
  assert.equal(removed.trusted, true);
  assert.deepEqual(c.main.at(-1), ["stop", href, defaultOrigin]);
  assert.ok(c.calls.some(url => url.endsWith("/revoke")));
  assert.deepEqual(memory, {});
  const restart = harness(local, stale);
  assert.equal((await restart.send("status")).sites.length, 0);
  assert.equal((await restart.send("pair")).error, "site_not_allowed");
  assert.equal(restart.injections.length, 0);
  await restart.send("allowSite", { origin: defaultOrigin, tabId: 1 });
  assert.equal((await restart.send("status")).approved, false);
});

test("approved navigation cannot move a session even to another allowed site", async () => {
  const origin = "https://demo.example";
  const c = harness({ sites: [defaultOrigin, origin] });
  c.tab.url = origin + "/a";
  assert.equal((await c.pair()).approvedOrigin, origin);
  await c.settled;
  c.tab.url = origin + "/b";
  await c.tabs.onUpdated.emit(c.tab.id, { url: c.tab.url });
  assert.equal((await c.send("status")).approvedOrigin, origin);
  c.tab.url = href;
  await c.tabs.onUpdated.emit(c.tab.id, { url: href });
  assert.equal((await c.send("status")).approved, false);
  assert.ok(c.injections.every(args => args[6] === origin));
});

test("failed site writes do not grant the site or preserve its live session", async () => {
  const c = harness({}, {}, { writing() { throw new Error("storage unavailable"); } });
  c.tab.url = "https://example.org";
  assert.equal((await c.send("allowSite", { origin: c.tab.url, tabId: 1 })).error, "site_storage");
  assert.equal((await c.pair()).error, "site_not_allowed");
  const flags = {};
  const live = harness({}, {}, flags);
  await live.pair();
  flags.writing = () => { throw new Error("storage unavailable"); };
  const failed = await live.send("removeSite", { origin: defaultOrigin });
  assert.equal(failed.error, "site_storage");
  assert.equal(failed.approved, false);
});

test("removal while renewal is in flight cannot resurrect a session", async () => {
  const flags = {}, local = {}, memory = {};
  const c = harness(local, memory, flags);
  await c.pair();
  await c.settled;
  const arrived = Promise.withResolvers(), resume = Promise.withResolvers();
  flags.pause = () => { arrived.resolve(); return resume.promise; };
  const renewal = c.renew();
  await arrived.promise;
  await c.send("removeSite", { origin: defaultOrigin });
  resume.resolve();
  await renewal;
  assert.equal((await c.send("status")).approved, false);
  assert.deepEqual([...local.sites], []);
  assert.deepEqual(memory, {});
});

test("concurrent approvals cannot lose a site edit and removing an unrelated site leaves the current tab alone", async () => {
  const c = harness();
  await c.pair();
  await c.settled;
  const other = "https://other.example";
  c.tabs.query = async () => [{ ...c.tab, id: 2, url: other }];
  const add = c.send("allowSite", { origin: other, tabId: 2 });
  const remove = c.send("removeSite", { origin: other });
  await Promise.all([add, remove]);
  const state = await c.send("status");
  assert.deepEqual([...state.sites], [defaultOrigin]);
  assert.equal(state.approvedOrigin, defaultOrigin);
  assert.equal(state.connected, true);
});
