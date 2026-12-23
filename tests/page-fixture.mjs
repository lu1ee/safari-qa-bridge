import { webcrypto } from "node:crypto";

export function pageFixture(href = "http://localhost:3000/demo") {
  class HTMLElement {
    constructor(tagName, innerText = "", attrs = {}) {
      Object.assign(this, { tagName, innerText, attrs, tabIndex: 0, isConnected: true, clicks: 0, events: [] });
    }
    getAttribute(name) { return this.attrs[name] ?? null; }
    hasAttribute(name) { return name in this.attrs; }
    get attributes() { return Object.entries(this.attrs).map(([name, value]) => ({ name, value })); }
    get outerHTML() { return JSON.stringify([this.tagName, this.attrs, this.innerText]); }
    getClientRects() { return this.hidden ? [] : [1]; }
    getBoundingClientRect() { return { left: nodes.indexOf(this) * 40, top: 0, width: 30, height: 20 }; }
    checkVisibility() { return !this.hidden; }
    closest(css) { return css.includes("disabled") && this.disabled ? this : null; }
    matches(css) {
      return css.split(",").some(s => s === this.tagName.toLowerCase() ||
        (s === "a[href]" && this.tagName === "A") || (s === '[role=' + this.attrs.role + ']' && this.attrs.role));
    }
    querySelector() { return null; }
    contains(el) { return el === this; }
    focus() { document.activeElement = this; }
    click() { this.clicks++; }
    scrollIntoView() { this.scrolled = true; }
    dispatchEvent(event) { this.events.push(event.type); }
  }
  class HTMLInputElement extends HTMLElement {
    constructor() { super("INPUT", "", { placeholder: "Search" }); this.type = "search"; }
    set value(value) { this._value = value; }
    get value() { return this._value || ""; }
  }
  class HTMLTextAreaElement extends HTMLInputElement {
    constructor() { super(); this.tagName = "TEXTAREA"; this.type = "textarea"; }
    set value(value) { super.value = value; }
    get value() { return super.value; }
  }
  const button = new HTMLElement("BUTTON", "Next");
  const input = new HTMLInputElement();
  const nodes = [button, input];
  let hit;
  const document = {
    title: "Private title", visibilityState: "visible", documentElement: { scrollHeight: 900 },
    querySelector: () => null, elementFromPoint: x => hit === undefined ? nodes[Math.floor(x / 40)] : hit,
    querySelectorAll(css) { return nodes.filter(el => el.matches(css)); }
  };
  const window = {};
  window.top = window;
  return { button, input, nodes, focus(el) { hit = el; }, globals: {
    document, window, HTMLElement, HTMLInputElement, HTMLTextAreaElement, Event, URL,
    PointerEvent: Event, MouseEvent: Event,
    location: new URL(href), innerWidth: 800, innerHeight: 600, scrollY: 0,
    crypto: webcrypto, TextEncoder, setTimeout, clearTimeout
  } };
}
