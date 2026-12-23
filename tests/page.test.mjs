import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { pageFixture } from "./page-fixture.mjs";

const source = readFileSync(new URL("../extension/page.js", import.meta.url), "utf8");
function setup() {
  const dom = pageFixture();
  const ctx = vm.createContext(dom.globals);
  let expire;
  ctx.setTimeout = (callback, ms) => { assert.equal(ms, 45000); expire = callback; };
  vm.runInContext(source, ctx);
  const run = (action, selector = "", text = "", ticket = "first") =>
    ctx.runOnPage(action, selector, ctx.location.href, text, ticket);
  const background = (action, selector = "", text = "") =>
    ctx.runOnPage(action, selector, ctx.location.href, text, "first", true);
  return { ...dom, run, background, ctx, expire: () => expire() };
}

test("inspect provides label and position selectors without field values or URLs", () => {
  const { run, input, button } = setup();
  input.value = "private query";
  button.innerText = "https://example.com";
  const result = run("inspect").result;
  assert.equal(result.fields[0].labelSelector, "label:Search");
  assert.equal(result.controls[0].selector, "item:1");
  assert.equal(result.controls[0].requiresApproval, true);
  assert.doesNotMatch(JSON.stringify(result), /example|private query/);
});

test("native setters handle search, text and textarea without submitting", () => {
  const { run, input, nodes, focus, button, ctx } = setup();
  for (const field of [input, new ctx.HTMLInputElement(), new ctx.HTMLTextAreaElement()]) {
    if (field !== input && field.tagName === "INPUT") field.type = "text";
    nodes[1] = field;
    focus(field);
    assert.equal(run("fill", "label:Search", "sample").result.ok, true);
    assert.equal(field.value, "sample");
    assert.deepEqual(field.events, ["input", "change"]);
    assert.equal(run("fill", "field:1", "").result.ok, true);
    assert.equal(field.value, "");
    assert.equal(button.clicks, 0);
    field.attrs.name = "account";
    assert.equal(run("fill", "field:1", "no").error, "unsafe_fill");
    assert.equal(field.value, "");
  }
});

test("ordinary links and named icons work, unsafe destinations and overlays do not", () => {
  const { run, button, focus, input } = setup();
  button.tagName = "A";
  button.innerText = "";
  button.attrs["aria-label"] = "Details";
  button.attrs.href = "/details";
  assert.equal(run("click", "item:1").result.ok, true);
  for (const href of ["https://example.com", "javascript:void(0)", "/login", "/checkout"]) {
    button.attrs.href = href;
    button.closest = css => css === "a" ? button : null;
    assert.equal(run("click", "item:1").error, "unsafe_click");
  }
  button.attrs.href = "/details";
  focus(input);
  assert.equal(run("click", "item:1").error, "unsafe_click");
  button.hidden = true;
  assert.equal(run("click", "a").error, "hidden");
  assert.equal(button.clicks, 1);
});

test("risk decisions require explicit one-use approval", async () => {
  for (const name of ["Buy", "Delete", "Subscribe", "Change account", "Send", "Publish", "", "결제"]) {
    const { run, button } = setup();
    button.innerText = name;
    assert.ok((await run("click", "button")).approval);
    assert.equal(button.clicks, 0);
    assert.equal((await run("approve")).result.ok, true);
    assert.equal((await run("approve")).error, "approval_invalid");
    assert.equal(button.clicks, 1);
  }
});

test("form submit approval binds the DOM node, form values, URL and deadline", async () => {
  for (const change of ["field", "label", "replace", "expire", "url", "overlay", "ticket", "sensitive"]) {
    const { button, run, input, expire, ctx, focus } = setup();
    button.form = new ctx.HTMLElement("FORM");
    button.form.elements = [input];
    button.type = "submit";
    input.value = "private query";
    assert.ok((await run("click", "button")).approval);
    assert.equal(Object.values(ctx.__qaPending).includes(input.value), false);
    if (change === "field") input.value = "new query";
    if (change === "label") button.innerText = "Other";
    if (change === "replace") button.isConnected = false;
    if (change === "expire") expire();
    if (change === "url") ctx.location = new URL("/other", ctx.location);
    if (change === "overlay") focus(input);
    if (change === "sensitive") input.attrs.name = "otp";
    const outcome = await run("approve", "", "", change === "ticket" ? "wrong" : "first");
    assert.equal(outcome.error, "approval_invalid", change);
    assert.equal(button.clicks, 0);
    assert.equal((await run("approve")).error, "approval_invalid");
  }
});

test("protected fields block inspection, screenshots and input", () => {
  for (const name of ["password", "otp", "credit-card", "cc-number", "email"]) {
    const { input, run, focus } = setup();
    input.attrs.name = name;
    focus(input);
    for (const action of ["guard", "inspect", "fill", "click"])
      assert.equal(run(action, "field:1", "no").blocked, true);
    assert.equal(input.value, "");
  }
});

test("capture checks withhold filled text even on an otherwise allowed page", () => {
  const { run, input } = setup();
  assert.equal(run("captureGuard").ok, true);
  input.value = "private query";
  assert.equal(run("captureGuard").error, "capture_not_allowed");
  assert.equal(run("guard").ok, true);
});

test("local search forms accept typing without bypassing approval for submission", async () => {
  const { run, input, button, focus, ctx } = setup();
  const form = new ctx.HTMLElement("FORM", "Search", { action: "/search", method: "get", role: "search" });
  form.elements = [input, button];
  input.form = button.form = form;
  input.attrs.name = "q";
  input.attrs.class = "rounded border";
  button.type = "submit";
  button.innerText = "Search";
  focus(input);
  assert.equal(run("fill", "field:1", "test").result.ok, true);
  assert.equal(button.clicks, 0);
  focus(button);
  assert.ok((await run("click", "button")).approval);
  form.attrs.action = "https://example.com/search";
  assert.equal((await run("approve")).error, "approval_invalid");
  focus(input);
  assert.equal(run("fill", "field:1", "no").error, "unsafe_fill");
  assert.equal(input.value, "test");
});

test("hidden documents need explicit background access for ordinary commands", () => {
  const { run, background, button, input, focus, ctx } = setup();
  assert.equal(run("inspect").result.visibilityState, "visible");
  ctx.document.visibilityState = "hidden";
  for (const action of ["guard", "inspect", "video", "scroll", "click", "fill", "captureGuard", "approve"])
    assert.equal(run(action, "button").error, "foreground_required", action);
  assert.equal(button.clicks, 0);
  assert.equal(background("guard").ok, true);
  assert.equal(background("inspect").result.visibilityState, "hidden");
  assert.equal(background("video").result.length, 0);
  assert.equal(background("scroll", "item:1").result.ok, true);
  assert.equal(button.scrolled, true);
  assert.equal(background("click", "button").result.ok, true);
  focus(input);
  assert.equal(background("fill", "field:1", "demo").result.ok, true);
  assert.equal(input.value, "demo");
  assert.equal(ctx.document.visibilityState, "hidden");
});

test("background access never issues or consumes a ticket to perform an action", async () => {
  for (const visibility of ["visible", "hidden"]) {
    const { run, background, button, ctx } = setup();
    button.innerText = "Delete";
    ctx.document.visibilityState = visibility;
    assert.equal(background("captureGuard").error, "foreground_required");
    assert.equal((await background("click", "button")).error, "foreground_required");
    assert.equal(ctx.__qaPending, undefined);
    ctx.document.visibilityState = "visible";
    assert.ok((await run("click", "button")).approval);
    ctx.document.visibilityState = visibility;
    assert.equal((await background("approve")).error, "foreground_required");
    ctx.document.visibilityState = "visible";
    assert.equal((await run("approve")).error, "approval_invalid");
    assert.equal(button.clicks, 0);
  }
});

test("hiding during fingerprint verification prevents ticket creation and execution", async () => {
  const { run, ctx, button } = setup();
  button.innerText = "Send";
  const issuing = run("click", "button");
  ctx.document.visibilityState = "hidden";
  assert.equal((await issuing).error, "foreground_required");
  assert.equal(ctx.__qaPending, undefined);
  ctx.document.visibilityState = "visible";
  assert.ok((await run("click", "button")).approval);
  const approving = run("approve");
  ctx.document.visibilityState = "hidden";
  assert.equal((await approving).error, "foreground_required");
  assert.equal(button.clicks, 0);
});

test("hidden tabs still enforce hit testing, sensitive fields and destination checks", () => {
  const { background, ctx, input, button, focus } = setup();
  ctx.document.visibilityState = "hidden";
  focus(null);
  assert.equal(background("click", "button").error, "unsafe_click");
  assert.equal(background("fill", "input", "no").error, "unsafe_fill");
  assert.equal(button.clicks, 0);
  assert.equal(input.value, "");
  focus(input);
  assert.equal(background("click", "button").error, "unsafe_click");
  input.attrs.name = "otp";
  assert.equal(background("inspect").blocked, true);
  delete input.attrs.name;
  ctx.location = new URL("https://example.com");
  assert.equal(background("guard").blocked, true);
});

test("a generic verb in a title does not classify unrelated navigation as a mutation", () => {
  const { background, ctx, button } = setup();
  ctx.document.visibilityState = "hidden";
  ctx.document.title = "Small changes, big ideas";
  button.innerText = "New";
  assert.equal(background("click", "label:New").result.ok, true);
  button.innerText = "Change account";
  assert.equal(background("click", "button").error, "foreground_required");
  ctx.document.title = "Account settings";
  button.innerText = "Next";
  assert.equal(background("click", "button").error, "foreground_required");
  assert.equal(button.clicks, 1);
});

test("hover sends synthetic pointer and mouse transitions without clicking or focusing", () => {
  const { run, button, input, ctx } = setup();
  const enter = ["pointerover", "pointerenter", "mouseover", "mouseenter"];
  const leave = ["pointerout", "pointerleave", "mouseout", "mouseleave"];
  const result = run("hover", "label:Next").result;
  assert.equal(result.ok, true);
  assert.equal(result.simulated, true);
  assert.equal(result.mode, "pointer-events");
  assert.deepEqual(button.events, enter);
  assert.equal(run("hover", "field:1").result.ok, true);
  assert.deepEqual(button.events, [...enter, ...leave]);
  assert.deepEqual(input.events, enter);
  assert.equal(run("hover", "none").result.mode, "pointer-events");
  assert.deepEqual(input.events, [...enter, ...leave]);
  assert.equal(ctx.document.activeElement, undefined);
  assert.equal(button.clicks, 0);
});

test("hover refuses an overlay, disabled control, and unsafe navigation", () => {
  const { run, button, input, focus } = setup();
  focus(input);
  assert.equal(run("hover", "button").error, "unsafe_hover");
  focus(button);
  button.disabled = true;
  assert.equal(run("hover", "button").error, "unsafe_hover");
  button.disabled = false;
  button.tagName = "A";
  button.attrs.href = "https://example.com";
  button.closest = css => css === "a" ? button : null;
  assert.equal(run("hover", "a").error, "unsafe_hover");
  assert.deepEqual(button.events, []);
});

test("an event handler cannot continue hover delivery on a hidden or protected page", () => {
  for (const change of ["hidden", "protected"]) {
    const { run, ctx, button } = setup();
    button.dispatchEvent = event => {
      button.events.push(event.type);
      if (change === "hidden") ctx.document.visibilityState = "hidden";
      else ctx.document.title = "Login";
    };
    const result = run("hover", "item:1");
    if (change === "hidden") assert.equal(result.error, "foreground_required");
    else assert.equal(result.blocked, true);
    assert.deepEqual(button.events, ["pointerover"]);
  }
});

test("focus follows positive tabindex then document order, backwards and forwards", () => {
  const { run, ctx, nodes, input, button } = setup();
  const extra = (props = {}) => Object.assign(new ctx.HTMLElement("BUTTON", "Details"), props);
  const first = extra({ tabIndex: 1 });
  const second = extra({ tabIndex: 2 });
  nodes.push(extra({ disabled: true }), extra({ hidden: true }), extra({ tabIndex: -1 }),
    extra({ innerText: "Login" }), second, first);
  for (const expected of [first, second, button, input, first]) {
    const result = run("key", "Tab").result;
    assert.equal(result.simulated, true);
    assert.equal(result.mode, "focus");
    assert.equal(ctx.document.activeElement, expected);
  }
  for (const expected of [input, button, second, first]) {
    assert.equal(run("key", "Shift+Tab").result.ok, true);
    assert.equal(ctx.document.activeElement, expected);
  }
  nodes.forEach(el => el.disabled = true);
  assert.equal(run("key", "Tab").error, "no_focus_target");
});

test("Enter activates only a focused control and never submits from a text field", () => {
  const { run, button, input, ctx } = setup();
  assert.equal(run("key", "Escape").error, "invalid_key");
  assert.equal(run("key", "Enter").error, "unsafe_key");
  input.form = new ctx.HTMLElement("FORM");
  input.focus();
  assert.equal(run("key", "Enter").error, "unsafe_key");
  assert.deepEqual(input.events, []);
  button.focus();
  const result = run("key", "Enter").result;
  assert.equal(result.mode, "click");
  assert.equal(result.simulated, true);
  assert.equal(button.clicks, 1);
  assert.deepEqual(button.events, []);
});

test("risky Enter requires the same focused control and unmodified form at approval", async () => {
  const { run, ctx, button, input } = setup();
  button.innerText = "Delete";
  button.form = new ctx.HTMLElement("FORM");
  button.form.elements = [input, button];
  button.focus();
  assert.ok((await run("key", "Enter")).approval);
  input.focus();
  assert.equal((await run("approve")).error, "approval_invalid");
  button.focus();
  assert.ok((await run("key", "Enter")).approval);
  input.value = "changed";
  assert.equal((await run("approve")).error, "approval_invalid");
  assert.equal(button.clicks, 0);
  assert.ok((await run("key", "Enter")).approval);
  const result = (await run("approve")).result;
  assert.equal(result.mode, "click");
  assert.equal(result.simulated, true);
  assert.equal(button.clicks, 1);
  assert.equal((await run("approve")).error, "approval_invalid");
});

test("key and hover require the foreground, including when the window is unfocused", () => {
  const { run, background, ctx, button } = setup();
  for (const [action, arg] of [["key", "Tab"], ["key", "Enter"], ["hover", "item:1"], ["hover", "none"]]) {
    ctx.document.visibilityState = "visible";
    assert.equal(background(action, arg).error, "foreground_required");
    ctx.document.visibilityState = "hidden";
    assert.equal(background(action, arg).error, "foreground_required");
    assert.equal(run(action, arg).error, "foreground_required");
  }
  assert.equal(ctx.document.activeElement, undefined);
  assert.deepEqual(button.events, []);
  assert.equal(button.clicks, 0);
});

test("hover allows a card's text child but refuses unrelated nested controls", () => {
  const { run, ctx, nodes, focus } = setup();
  const card = new ctx.HTMLElement("ARTICLE");
  const child = new ctx.HTMLElement("SPAN");
  card.contains = node => node === child;
  nodes.push(card);
  focus(child);
  assert.equal(run("hover", "article").result.mode, "pointer-events");
  child.closest = () => child;
  assert.equal(run("hover", "article").error, "unsafe_hover");
});
