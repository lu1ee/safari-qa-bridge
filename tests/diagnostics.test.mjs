import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { pageFixture } from "./page-fixture.mjs";

const source = readFileSync(new URL("../extension/diagnostics.js", import.meta.url), "utf8");
const inactive = { active: false, events: [] };
const unavailable = { error: "diagnostics_unavailable" };

function setup() {
  const { globals, input } = pageFixture();
  const { window } = globals;
  const listeners = new Map();
  const timers = new Set();
  let now = 100;
  let observer;
  const original = {
    warn(value) { return [this, value]; },
    error(value) { throw value; }
  };
  window.console = { ...original };
  window.addEventListener = (type, fn) => listeners.set(type, fn);
  window.removeEventListener = (type, fn) => {
    if (listeners.get(type) === fn) listeners.delete(type);
  };
  const ctx = vm.createContext({
    ...globals,
    performance: { now: () => now },
    setInterval(fn) { timers.add(fn); return fn; },
    clearInterval(fn) { timers.delete(fn); },
    PerformanceObserver: class {
      constructor(fn) { this.fn = fn; }
      observe(options) {
        assert.deepEqual(structuredClone(options), { entryTypes: ["resource"] });
        observer = this;
      }
      disconnect() { observer = null; }
    }
  });
  const run = (action, href = globals.location.href) =>
    structuredClone(vm.runInContext("(" + source + ")", ctx)(action, href));
  function clean() {
    assert.equal(listeners.size, 0);
    assert.equal(timers.size, 0);
    assert.ok(!observer);
    assert.equal(Object.getOwnPropertySymbols(window).length, 0);
    assert.equal(window.console.error, original.error);
  }
  return {
    ctx, input, run, clean, original, log: window.console, listeners,
    tick(ms) { now += ms; for (const fn of timers) fn(); },
    get resources() { return observer.fn; }
  };
}

test("only explicit start enables capture and original console behavior is preserved", () => {
  const { run, log, listeners, clean, original } = setup();
  for (const action of ["read", "keepalive", "clear", "stop"]) assert.deepEqual(run(action), inactive);
  clean();
  assert.equal(run("start").active, true);
  const wrapped = log.warn;
  let inspected = false;
  const opaque = new Proxy({}, { get() { inspected = true; throw new Error(); } });
  const [receiver, value] = log.warn.call(log, opaque, "Hydration failed: private");
  assert.equal(receiver, log);
  assert.equal(value, opaque);
  assert.throws(() => log.error(opaque), error => error === opaque);
  listeners.get("error")(opaque);
  listeners.get("unhandledrejection")(opaque);
  assert.equal(inspected, false);
  assert.equal(run("start").active, true);
  assert.equal(log.warn, wrapped);
  const kinds = ["console_warn", "console_error", "error", "rejection"];
  assert.deepEqual(run("read").events, kinds.map((kind, i) => ({
    kind, at: 0, category: i ? "other" : "hydration", status: null, duration: null
  })));
  assert.deepEqual(run("stop"), inactive);
  clean();
  assert.equal(log.warn, original.warn);
  wrapped("late");
  assert.deepEqual(run("start").events, []);
  assert.deepEqual(run("read").events, []);
});

test("bounded resource metadata excludes pending pre-start and pre-clear requests", () => {
  const env = setup();
  const { run, tick, log } = env;
  run("start");
  const deliver = env.resources;
  const item = { entryType: "resource", initiatorType: "fetch", startTime: 101,
    responseStatus: 502, duration: 12.7, get name() { throw new Error("private"); } };
  tick(30);
  deliver({ getEntries: () => [Object.assign(Object.create(item), { startTime: 99 }), item,
    { entryType: "resource", startTime: 105, initiatorType: "private", responseStatus: 0 }] });
  assert.deepEqual(run("read").events, [
    { kind: "resource", at: 30, category: "fetch", status: 502, duration: 13 },
    { kind: "resource", at: 30, category: "other", status: null, duration: null }
  ]);
  assert.equal(run("clear").active, true);
  deliver({ getEntries: () => [item] });
  assert.deepEqual(run("read").events, []);
  for (let i = 0; i < 105; i++) { tick(1); log.warn("private"); }
  const events = run("read").events;
  assert.equal(events.length, 100);
  assert.equal(events[0].at, 36);
  run("stop");
  deliver({ getEntries() { throw new Error("late"); } });
  env.clean();
});

test("page exit, expiry and protected screens remove all hooks without replacing page edits", () => {
  for (const change of [
    env => env.listeners.get("pagehide")(),
    env => { env.ctx.location.pathname = "/another"; },
    env => { env.ctx.document.title = "Login"; },
    env => { env.input.attrs.autocomplete = "email"; },
    env => { env.ctx.document.querySelector = () => ({}); },
    env => env.tick(30000)
  ]) {
    const env = setup();
    env.run("start");
    env.log.warn("private");
    const replacement = env.log.warn = () => {};
    change(env);
    env.tick(1000);
    env.clean();
    assert.equal(env.log.warn, replacement);
    assert.deepEqual(env.run("read"), inactive);
  }
});

test("read and keepalive extend the lease only while active", () => {
  const { run, tick, clean } = setup();
  run("start");
  tick(29000);
  assert.equal(run("keepalive").active, true);
  tick(29000);
  assert.equal(run("read").active, true);
  tick(30000);
  clean();
  assert.deepEqual(run("keepalive"), inactive);
});

test("rejects unsafe or stale starts and rolls back incomplete installation", () => {
  const { run, ctx, clean, log, original } = setup();
  assert.deepEqual(run("start", "http://localhost:3000/other"), unavailable);
  ctx.location.pathname = "/payment";
  assert.deepEqual(run("start"), unavailable);
  ctx.location.pathname = "/demo";
  ctx.PerformanceObserver = undefined;
  assert.deepEqual(run("start"), unavailable);
  clean();
  assert.equal(log.warn, original.warn);
  const key = Symbol.for("safari-qa-bridge.diagnostics.v1");
  Object.defineProperty(ctx.window, key, { get() { throw new Error("collision"); } });
  assert.deepEqual(run("start"), unavailable);
  assert.equal(log.warn, original.warn);
});
