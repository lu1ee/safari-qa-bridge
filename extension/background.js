let session = null;
const defaultSite = "http://localhost:3000";
const maxSites = 20;
let sites = [];
let siteEdits = Promise.resolve();

async function currentTab() {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.active && Number.isInteger(tab.id) && Number.isInteger(tab.windowId))
      return tab;
  } catch { /* A closed or inaccessible tab must not prevent revoking a different site. */ }
}

function siteFor(tab) {
  const origin = siteOrigin(tab?.url);
  return origin && checkLocation(tab.url, origin) ? origin : null;
}

// Only extension popup messages reach this function. Never accept a typed hostname
// or a stale popup referring to an earlier active tab when adding a site.
async function editSite({ type, origin, tabId }) {
  if (!origin || siteOrigin(origin) !== origin) return "unsupported_tab";
  let next;
  if (type === "allowSite") {
    const tab = await currentTab();
    if (tab?.id !== tabId || siteFor(tab) !== origin) return "tab_changed";
    if (sites.includes(origin)) return;
    if (sites.length >= maxSites) return "site_limit";
    next = [...sites, origin];
  } else {
    if (!sites.includes(origin)) return;
    next = sites.filter(site => site !== origin);
    if (session?.origin === origin) await release(session);
  }
  await browser.storage.local.set({ sites: next });
  sites = next;
}

let deviceKey;
let forgetting = false;
let notice = "";
const alarm = "resume-approved-tab";
const hex64 = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const encoder = new TextEncoder();

async function post(path, body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const response = await fetch("http://127.0.0.1:47831/" + path, {
    method: "POST", headers, body: JSON.stringify(body), credentials: "omit",
    redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(4000)
  });
  if (path === "result" && response.status === 409) return {};
  if (path === "connect" && response.status === 403 &&
      (await response.json()).error === "credential_rejected") throw new Error("denied");
  if (!response.ok) throw new Error("bridge_error");
  return response.json();
}

function importKey(value) {
  return crypto.subtle.importKey("raw", encoder.encode(value),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function sign(key, message) {
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(signature), n => n.toString(16).padStart(2, "0")).join("");
}

async function authenticate(action, credential, s) {
  const { nonce } = await post("challenge", {});
  if (!hex64(nonce)) throw new Error("invalid_server");
  const key = await importKey(credential);
  const scope = s ? ":" + s.approvalId + ":" + s.origin : "";
  const proof = await sign(key, action + ":" + nonce + scope);
  if (s) current(s);
  const auth = await post(action, s ? { nonce, proof, site: s.origin, approvalId: s.approvalId } : { nonce, proof });
  if (action === "forget") {
    if (auth.ok !== true) throw new Error("invalid_server");
    return;
  }
  const { token, expiresAt } = auth;
  if (!hex64(token) || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
      expiresAt > Date.now() + 900000 || !hex64(auth.proof) ||
      !await crypto.subtle.verify("HMAC", key,
        Uint8Array.from(auth.proof.match(/../g), byte => parseInt(byte, 16)),
        encoder.encode(`session:${nonce}:${token}:${expiresAt}${scope}`)))
    throw new Error("invalid_server");
  if (s && !deviceKey) {
    s.candidate = await sign(key, "device:" + nonce);
    current(s);
  }
  return { token, expiresAt };
}

// Site preferences and the device credential survive restart. Never persist a bearer token.
function newSession(tab, capture, background, diagnostics) {
  return { id: tab.id, windowId: tab.windowId, origin: tab.origin, approvalId: tab.approvalId, capture: capture === true,
    background: background === true, diagnostics: diagnostics === true, epoch: 0, retry: 1000, busy: false, approved: false };
}

function current(s) {
  if (session !== s) throw new Error("cancelled");
}

function revoke(token) {
  if (token) void post("revoke", {}, token).catch(() => {});
}

// Serialize writes so a pending set cannot finish after a later removal.
let writes = Promise.resolve();
function persist(operation) {
  const pending = writes.then(operation);
  writes = pending.catch(() => {});
  return pending;
}

async function release(s, forget = false) {
  if (s !== session) return;
  endClip(s, true);
  session = null;
  clearTimeout(s?.timer);
  if (forget) deviceKey = undefined;
  if (!forget) revoke(s?.token);
  const cleanup = stopDiagnostics(s);
  await persist(() => Promise.all([
    browser.alarms.clear(alarm),
    browser.storage.session?.remove("approval"),
    forget && browser.storage.local.remove("deviceKey")
  ]));
  await cleanup;
}

function unsafeTab(s, reason = "tab_changed") {
  if (session === s) {
    notice = reason;
    void release(s);
  }
  throw new Error("unsafe_tab");
}

// Background access belongs to the approved tab. Pairing, capture and confirmation
// never opt in, even when the user allows ordinary actions in a hidden tab.
const backgroundActions = new Set(["inspect", "video", "click", "fill", "scroll", "guard"]);

async function ready(s, action) {
  // Cleanup can only remove hooks, including after release or loss of focus.
  const cleanup = action === "cleanup";
  if (!cleanup) current(s);
  const [tab, win] = await Promise.all([
    browser.tabs.get(s.id), browser.windows.getLastFocused()
  ]).catch(() => unsafeTab(s));
  if (!cleanup) current(s);
  if (!tab || tab.id !== s.id || tab.windowId !== s.windowId || !checkLocation(tab.url, s.origin)) unsafeTab(s);
  if (tab.status !== "complete") {
    if (!s.approved) throw new Error("loading");
    return null;
  }
  const background = !win.focused || win.id !== s.windowId || !tab.active;
  if (!cleanup && background && !(s.approved && s.background && backgroundActions.has(action))) return null;
  return { href: tab.url, background };
}

async function inject(s, { href, background }, action, selector = "", text = "", ticket = "") {
  if (action === "cleanup" || action === "diagnostics") {
    if (action !== "cleanup") current(s);
    const operation = action === "cleanup" ? "stop" : selector;
    const [frame] = await browser.scripting.executeScript({
      target: { tabId: s.id }, world: "MAIN", func: runDiagnostics, args: [operation, href, s.origin]
    });
    if (action !== "cleanup") current(s);
    return frame?.result;
  }
  current(s);
  const [frame] = await browser.scripting.executeScript({
    target: { tabId: s.id }, func: runOnPage, args: [action, selector, href, text, ticket, background, s.origin]
  }).catch(() => unsafeTab(s));
  current(s);
  if (!frame?.result) unsafeTab(s);
  if (frame.result.blocked) unsafeTab(s, "protected_screen");
  return frame.result;
}

// Only the popup sees the ticket. The page owns the exact control and any input text.
function pendingAction(s) {
  const p = s?.pending;
  if (!p) return;
  if (session !== s || !deviceKey || !s.approved || !s.token || s.token !== p.token ||
      s.epoch !== p.epoch || Date.now() >= p.expiresAt) {
    delete s.pending;
    return;
  }
  return p;
}

async function decide(s, request) {
  const p = pendingAction(s);
  if (!p || p.ticket !== request.ticket) return "invalid";
  if (request.type === "reject") {
    delete s.pending;
    return "rejected";
  }
  if (p.checking) return "invalid";
  p.checking = true;
  try {
    // Check without taking a command from the server's delivery queue.
    const auth = await post("check", {}, p.token);
    const target = await ready(s);
    if (auth.ok !== true || target?.href !== p.href || pendingAction(s) !== p) return "invalid";
    delete s.pending;
    s.executing = p;
    const outcome = await inject(s, target, "approve", "", "", p.ticket);
    if (outcome.error === "approval_invalid" || outcome.error === "foreground_required") return "invalid";
    return outcome.result?.ok === true ? "approved" : "failed";
  } catch {
    return "failed";
  } finally {
    if (s.pending === p) delete s.pending;
    if (s.executing === p) delete s.executing;
  }
}

// MAIN runs in the page's realm. Treat its entire response as untrusted.
function validDiagnostics(value) {
  const exact = (obj, ...keys) => obj && typeof obj === "object" && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));
  const milliseconds = n => Number.isInteger(n) && n >= 0 && n <= 86400000;
  return exact(value, "active", "events") && typeof value.active === "boolean" &&
    Array.isArray(value.events) && value.events.length <= 100 &&
    Object.keys(value.events).length === value.events.length &&
    value.events.every(e => exact(e, "kind", "category", "at", "status", "duration") &&
      ["console_error", "console_warn", "error", "rejection", "resource"].includes(e.kind) &&
      ["hydration", "script", "style", "image", "fetch", "xhr", "media", "other"].includes(e.category) &&
      milliseconds(e.at) && (e.duration === null || milliseconds(e.duration)) &&
      (e.status === null || (Number.isInteger(e.status) && e.status >= 100 && e.status <= 599)));
}

async function stopDiagnostics(s) {
  if (!s?.recording) return;
  delete s.recording;
  try {
    const target = await ready(s, "cleanup");
    if (target && !s.recording && (!session || session === s)) await inject(s, target, "cleanup");
  } catch { /* A closed or inaccessible page expires its own lease. */ }
}

async function diagnostics(s, operation) {
  if (!s.approved || !s.diagnostics) return { error: "diagnostics_not_allowed" };
  const epoch = s.epoch, focus = s.focus;
  const mode = operation === "start" ? "start" : "guard";
  const changed = () => epoch !== s.epoch || focus !== s.focus || s.expiresAt <= Date.now();
  try {
    const target = await ready(s, mode);
    if (!target) return { error: "foreground_required" };
    if (changed() || (s.recording && s.recording.href !== target.href)) return { error: "tab_changed" };
    if (!(await inject(s, target, "guard")).ok) return { error: "foreground_required" };
    if ((await ready(s, mode))?.href !== target.href || changed()) return { error: "tab_changed" };
    // Never inherit an old page buffer after a background script restart.
    if (["read", "clear"].includes(operation) && !s.recording) return { result: { active: false, events: [] } };
    if (operation === "start" && !s.recording) {
      const stopped = await inject(s, target, "diagnostics", "stop");
      if (!validDiagnostics(stopped) || stopped.active || stopped.events.length)
        return { error: "diagnostics_unavailable" };
      if ((await ready(s, mode))?.href !== target.href || changed()) return { error: "tab_changed" };
      s.recording = { href: target.href };
    }
    const result = await inject(s, target, "diagnostics", operation);
    if ((await ready(s, mode))?.href !== target.href || changed()) return { error: "tab_changed" };
    if (!result || result.error === "diagnostics_unavailable") return { error: "diagnostics_unavailable" };
    if (!validDiagnostics(result) || (operation !== "read" && result.events.length) ||
        (result.active && (!s.recording || operation === "stop"))) return { error: "diagnostics_invalid" };
    if (!result.active) delete s.recording;
    else if (operation === "start" || operation === "keepalive") s.recording.last = Date.now();
    return { result };
  } catch {
    return { error: session === s ? "diagnostics_unavailable" : "tab_changed" };
  }
}

async function execute(s, { action, args }, clip) {
  if (action === "recording") return clipCommand(s, args);
  if (action === "diagnostics") {
    if (!["start", "read", "stop", "clear"].includes(args?.operation) || Object.keys(args).length !== 1)
      return { error: "diagnostics_invalid" };
    const outcome = await diagnostics(s, args.operation);
    if (outcome.error && !(s.background && outcome.error === "foreground_required")) await stopDiagnostics(s);
    return outcome;
  }
  const simulated = action === "key" || action === "hover";
  const changesPage = simulated || ["click", "fill", "scroll"].includes(action);
  if (!changesPage && !["inspect", "video", "screenshot"].includes(action))
    return { error: "invalid_action" };
  if (changesPage && (pendingAction(s) || s.executing)) return { error: "approval_pending" };
  if (action === "key" && !["Tab", "Shift+Tab", "Enter"].includes(args?.key))
    return { error: "invalid_key" };
  const epoch = s.epoch;
  const focus = s.focus;
  const target = await ready(s, action);
  if (!target || epoch !== s.epoch || focus !== s.focus)
    return { error: simulated ? "foreground_required" : "tab_not_ready" };
  const { href, background } = target;
  if (action !== "screenshot") {
    const selector = action === "key" ? args.key : args?.selector;
    const canRequest = action === "click" || action === "fill" || (action === "key" && selector === "Enter");
    const ticket = canRequest && !background ? crypto.randomUUID() : "";
    const outcome = await inject(s, target, action, selector, action === "fill" ? args?.text : "", ticket);
    if (!outcome.approval) return outcome;
    if (!ticket) return { error: "foreground_required" };
    if (epoch !== s.epoch || !s.token || s.expiresAt <= Date.now()) return { error: "tab_changed" };
    const expiresAt = Math.min(Date.now() + 45000, s.expiresAt);
    const { label, reason } = outcome.approval;
    s.pending = { ticket, href, epoch, token: s.token, expiresAt, action, label, reason };
    return { result: { approvalRequired: true, expiresAt } };
  }
  if (!s.capture) return { error: "capture_not_allowed" };

  if (!(await inject(s, target, "captureGuard")).ok) return { error: "capture_not_allowed" };
  if ((await ready(s))?.href !== href || epoch !== s.epoch || focus !== s.focus) return { error: "tab_changed" };
  if (clip && !canCapture(s, clip)) return { error: "tab_changed" };
  const image = await browser.tabs.captureVisibleTab(s.windowId, { format: "jpeg", quality: clip ? 45 : 75 });
  if ((await ready(s))?.href !== href || epoch !== s.epoch || focus !== s.focus) return { error: "tab_changed" };
  if (!(await inject(s, target, "captureGuard")).ok) return { error: "capture_not_allowed" };
  if ((await ready(s))?.href !== href || epoch !== s.epoch || focus !== s.focus) return { error: "tab_changed" };
  if (!image.startsWith("data:image/jpeg;base64,/9j/") || image.length > 8000000)
    return { error: "unsupported_capture" };
  return { result: { data: image.split(",")[1], mimeType: "image/jpeg" } };
}

async function connect(s, credential) {
  const target = await ready(s, "guard");
  if (!target || !(await inject(s, target, "guard")).ok) return false;
  const auth = await authenticate("connect", credential, s);
  try {
    const latest = await ready(s, "guard");
    if (latest?.href !== target.href || !(await inject(s, latest, "guard")).ok) return false;
    if (!s.approved) {
      if (!deviceKey) {
        await persist(() => browser.storage.local.set({ deviceKey: s.candidate }));
        current(s);
        deviceKey = s.candidate;
      }
      const { id, windowId, origin, approvalId, capture, background, diagnostics } = s;
      await persist(() => browser.storage.session?.set({ approval: { id, windowId, origin, approvalId, capture, background, diagnostics } }));
      current(s);
      s.approved = true;
      browser.alarms.create(alarm, { periodInMinutes: 1 });
    }
    Object.assign(s, auth, { lastContact: Date.now() });
    return true;
  } finally {
    if (s.token !== auth.token) revoke(auth.token);
  }
}

async function rejectCredential(s) {
  notice = "device_denied";
  await release(s, true);
}

// A single loop owns renewal and command delivery. Never replay a failed result.
async function poll(s) {
  if (session !== s || !s.approved || s.busy) return;
  s.busy = true;
  clearTimeout(s.timer);
  let delay = 650;
  try {
    if (!s.token || s.expiresAt - Date.now() <= 30000) {
      endClip(s, true);
      delete s.pending;
      s.token = undefined;
      if (!await connect(s, deviceKey)) {
        await stopDiagnostics(s);
        delay = 3000;
        return;
      }
    }
    current(s);
    const { command } = await post("poll", {}, s.token);
    current(s);
    s.lastContact = Date.now();
    if (command) {
      const outcome = await execute(s, command).catch(() => ({ error: "execution_failed" }));
      current(s);
      await post("result", { id: command.id, ...outcome }, s.token);
    }
    if (s.recording && Date.now() - s.recording.last >= 10000) {
      const outcome = await diagnostics(s, "keepalive");
      if (outcome.error) await stopDiagnostics(s);
    }
    s.retry = 1000;
  } catch (error) {
    if (session !== s) return;
    if (error.message === "denied") return await rejectCredential(s);
    endClip(s, true);
    delete s.pending;
    s.token = undefined;
    await stopDiagnostics(s);
    delay = s.retry;
    s.retry = Math.min(s.retry * 2, 30000);
  } finally {
    s.busy = false;
    if (session === s) s.timer = setTimeout(() => poll(s), delay);
  }
}

async function pair({ code, capture, background, diagnostics, origin, tabId }) {
  if (session || forgetting) return;
  if (!deviceKey && !hex64(code)) return "invalid_code";
  notice = "";
  const s = session = newSession({ origin, approvalId: crypto.randomUUID() }, capture, background, diagnostics);
  try {
    const tab = await currentTab();
    current(s);
    if (!siteFor(tab)) throw new Error("unsupported_tab");
    if (tab.id !== tabId || siteFor(tab) !== origin) throw new Error("tab_changed");
    if (!sites.includes(origin)) throw new Error("site_not_allowed");
    s.id = tab.id;
    s.windowId = tab.windowId;
    const key = deviceKey || await sign(await importKey(code), "safari-qa-device-v1");
    current(s);
    s.candidate = key;
    if (!await connect(s, key)) throw new Error("not_ready");
    delete s.candidate;
    void poll(s);
  } catch (error) {
    if (session !== s) return;
    if (error.message === "denied") return rejectCredential(s);
    await release(s);
    return ["loading", "not_ready", "unsupported_tab", "tab_changed", "site_not_allowed", "invalid_server", "bridge_error"]
      .includes(error.message) ? error.message : "connection_failed";
  }
}

async function forget() {
  if (forgetting) return;
  forgetting = true;
  const key = deviceKey || session?.candidate;
  notice = "";
  try {
    await release(session, true);
    if (key) {
      try { await authenticate("forget", key); }
      catch { notice = "safari_disconnect_required"; }
    }
  } finally {
    forgetting = false;
  }
}

async function restore() {
  const { sites: saved } = await browser.storage.local.get("sites");
  if (saved === undefined) sites = [defaultSite];
  else if (Array.isArray(saved) && saved.length <= maxSites &&
      saved.every(site => typeof site === "string" && siteOrigin(site) === site)) sites = [...new Set(saved)];
  const { deviceKey: key } = await browser.storage.local.get("deviceKey");
  if (!hex64(key)) return;
  deviceKey = key;
  const approval = (await browser.storage.session?.get("approval"))?.approval;
  if (!Number.isInteger(approval?.id) || !Number.isInteger(approval.windowId) ||
      !sites.includes(approval.origin) || typeof approval.approvalId !== "string") return;
  session = newSession(approval, approval.capture, approval.background, approval.diagnostics);
  session.approved = true;
  void poll(session);
}
const restored = restore();

browser.runtime.onMessage.addListener(async (request, sender) => {
  if (sender.id !== browser.runtime.id || sender.url !== browser.runtime.getURL("popup.html") ||
      sender.tab) return;
  await restored;
  let error;
  // Safari can suspend the background timer while the server expires its session.
  // Resume via the same polling loop instead of trusting a cached token.
  if (request.type === "status" && session?.approved && session.token &&
      Date.now() - session.lastContact >= 10000) await poll(session);
  if (request.type === "clipStart") error = await startClip(session);
  if (request.type === "clipStop" || request.type === "clipDiscard")
    endClip(session, request.type === "clipDiscard");
  if (request.type === "allowSite" || request.type === "removeSite") {
    siteEdits = siteEdits.then(() => editSite(request)).catch(() => "site_storage");
    error = await siteEdits;
  }
  if (request.type === "pair") {
    await siteEdits;
    error = await pair(request);
  }
  if (request.type === "release") await release(session);
  if (request.type === "disconnect") await forget();
  let decision;
  if (request.type === "approve" || request.type === "reject") decision = await decide(session, request);
  const tab = await currentTab();
  const p = pendingAction(session);
  const pending = p && !p.checking ? { ticket: p.ticket, action: p.action, label: p.label,
    reason: p.reason, expiresAt: p.expiresAt, tabId: session.id } : undefined;
  return { sites: [...sites], currentOrigin: siteFor(tab), currentTabId: tab?.id ?? null,
    approvedOrigin: session?.approved ? session.origin : null, approvedTabId: session?.approved ? session.id : null,
    pending, decision, clip: clipState(session), connected: !!session?.token && session.expiresAt > Date.now() && Date.now() - session.lastContact < 15000, trusted: !!deviceKey,
    approved: !!session?.approved, capture: !!session?.capture, background: !!session?.background,
    diagnostics: !!session?.diagnostics, collecting: !!session?.recording?.last,
    expiresAt: session?.expiresAt, error: error || notice };
});

browser.alarms.onAlarm.addListener(async ({ name }) => {
  await restored;
  if (name === alarm && session) void poll(session);
});
browser.tabs.onRemoved.addListener(async id => {
  await restored;
  if (id === session?.id) {
    delete session.recording;
    await release(session);
  }
});
browser.tabs.onUpdated.addListener(async (id, change) => {
  await restored;
  if (id !== session?.id) return;
  const s = session;
  if (change.url || change.status) { endClip(s); s.epoch++; }
  if (change.url && !checkLocation(change.url, s.origin)) return release(s);
  if (change.url || change.status === "loading") await stopDiagnostics(s);
  if (change.status === "complete" || change.url) {
    void ready(s, "guard").then(target => target && inject(s, target, "guard")).catch(() => {});
  }
});
browser.tabs.onActivated.addListener(({ windowId }) => {
  if (windowId !== session?.windowId) return;
  endClip(session);
  session.epoch++;
  if (!session.background) return stopDiagnostics(session);
});
browser.windows.onFocusChanged.addListener(windowId => {
  // Safari may temporarily report WINDOW_ID_NONE while opening its own popup.
  // A different browser window invalidates the ticket, even if focus returns.
  if (!session) return;
  endClip(session);
  session.focus = (session.focus || 0) + 1;
  if (windowId !== session.windowId && !session.background) void stopDiagnostics(session);
  if (windowId !== browser.windows.WINDOW_ID_NONE && windowId !== session.windowId) session.epoch++;
});
