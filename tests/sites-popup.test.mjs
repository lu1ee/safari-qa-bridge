import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../extension/popup.js", import.meta.url), "utf8");
const site = "https://qa.example.org:8443";
const base = { currentOrigin: site, currentTabId: 7, sites: [], trusted: true };

function fixture() {
  const nodes = new Map();
  const requests = [];
  const create = () => ({
    dataset: {}, children: [], value: "", checked: false,
    setAttribute(key, value) { this[key] = value; },
    addEventListener(type, fn) { this[type] = fn; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; }
  });
  const el = key => {
    if (!nodes.has(key)) nodes.set(key, create());
    return nodes.get(key);
  };
  let status = base;
  const context = vm.createContext({
    document: { querySelector: el, createElement: create, querySelectorAll: () => [],
      body: { classList: { toggle() {} } } },
    browser: { runtime: { sendMessage: async request => {
      requests.push({ ...request });
      return status;
    } } },
    setInterval() {}
  });
  vm.runInContext(source, context);
  return { el, requests, async show(next) { status = next; await context.update("status"); },
    pair: () => context.update("pair") };
}

test("site changes require an explicit origin and tab, never implicitly pairing", async () => {
  const { el, show, requests, pair } = fixture();
  await show(base);
  assert.equal(el("form").hidden, true);
  await pair();
  assert.ok(!requests.some(r => r.type === "pair"));
  await el("#allowSite").click();
  assert.deepEqual(requests.at(-1), { type: "allowSite", origin: site, tabId: 7 });
  await show({ ...base, sites: [site] });
  assert.equal(el("form").hidden, false);
  assert.ok(!requests.some(r => r.type === "pair"));
  el("#capture").checked = true;
  el("#code").value = "pending";
  await show({ ...base, sites: [site], currentTabId: 8 });
  assert.equal(el("#capture").checked, false);
  assert.equal(el("#code").value, "");
  await pair();
  assert.deepEqual(requests.at(-1), { type: "pair", code: "", tabId: 8, origin: site,
    capture: false, diagnostics: false, background: false });
});

test("another active tab cannot start recording or inherit a grant; removal is exact", async () => {
  const { el, show, requests } = fixture();
  const active = { ...base, sites: [site], approvedOrigin: site, approvedTabId: 7,
    approved: true, connected: true, capture: true };
  await show(active);
  assert.equal(el("#clip").hidden, false);
  await show({ ...active, currentTabId: 8 });
  assert.equal(el("#clip").hidden, true);
  assert.equal(el("form").hidden, true);
  assert.ok(el("#approvedSite").textContent.includes(site));
  await show({ ...active, currentOrigin: null });
  assert.equal(el("#allowSite").hidden, true);
  const [name, remove] = el("#siteList").children[0].children;
  assert.equal(name.textContent, site);
  await remove.click();
  assert.deepEqual(requests.at(-1), { type: "removeSite", origin: site });
  await show(base);
  assert.equal(el("#siteList").children.length, 0);
  assert.equal(el("form").hidden, true);
});
