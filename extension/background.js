let session = null;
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
  const proof = await sign(key, action + ":" + nonce);
  if (s) current(s);
  const auth = await post(action, { nonce, proof });
  if (action === "forget") {
    if (auth.ok !== true) throw new Error("invalid_server");
    return;
  }
  const { token, expiresAt } = auth;
  if (!hex64(token) || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
      expiresAt > Date.now() + 900000 || !hex64(auth.proof) ||
      !await crypto.subtle.verify("HMAC", key,
        Uint8Array.from(auth.proof.match(/../g), byte => parseInt(byte, 16)),
        encoder.encode(`session:${nonce}:${token}:${expiresAt}`)))
    throw new Error("invalid_server");
  if (s && !deviceKey) {
    s.candidate = await sign(key, "device:" + nonce);
    current(s);
  }
  return { token, expiresAt };
}

// Only the device credential survives a browser restart. Never persist a bearer token.
function newSession(tab, capture) {
  return { id: tab.id, windowId: tab.windowId, capture: capture === true,
    epoch: 0, retry: 1000, busy: false, approved: false };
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
  session = null;
  clearTimeout(s?.timer);
  if (forget) deviceKey = undefined;
  if (!forget) revoke(s?.token);
  await persist(() => Promise.all([
    browser.alarms.clear(alarm),
    browser.storage.session?.remove("approval"),
    forget && browser.storage.local.remove("deviceKey")
  ]));
}

function unsafeTab(s) {
  if (session === s) {
    notice = "탭 권한이나 화면이 변경되어 승인을 해제했습니다.";
    void release(s);
  }
  throw new Error("unsafe_tab");
}

async function ready(s) {
  current(s);
  const [tab, win] = await Promise.all([
    browser.tabs.get(s.id), browser.windows.getLastFocused()
  ]).catch(() => unsafeTab(s));
  current(s);
  if (tab.windowId !== s.windowId || !tab.url || !checkLocation(tab.url)) unsafeTab(s);
  if (!win.focused || win.id !== s.windowId || !tab.active || tab.status !== "complete")
    return null;
  return tab.url;
}

async function inject(s, href, action, selector = "") {
  current(s);
  const [frame] = await browser.scripting.executeScript({
    target: { tabId: s.id }, func: runOnPage, args: [action, selector, href]
  }).catch(() => unsafeTab(s));
  current(s);
  if (!frame?.result || frame.result.blocked) unsafeTab(s);
  return frame.result;
}

async function execute(s, { action, args }) {
  const epoch = s.epoch;
  const href = await ready(s);
  if (!href || epoch !== s.epoch) return { error: "tab_not_ready" };
  if (action !== "screenshot") return inject(s, href, action, args?.selector);
  if (!s.capture) return { error: "capture_not_allowed" };

  if (!(await inject(s, href, "guard")).ok) return { error: "blocked_screen" };
  if (await ready(s) !== href || epoch !== s.epoch) return { error: "tab_changed" };
  const image = await browser.tabs.captureVisibleTab(s.windowId, { format: "jpeg", quality: 75 });
  if (await ready(s) !== href || epoch !== s.epoch) return { error: "tab_changed" };
  if (!(await inject(s, href, "guard")).ok) return { error: "blocked_screen" };
  if (await ready(s) !== href || epoch !== s.epoch) return { error: "tab_changed" };
  if (!image.startsWith("data:image/jpeg;base64,/9j/") || image.length > 8000000)
    return { error: "unsupported_capture" };
  return { result: { data: image.split(",")[1], mimeType: "image/jpeg" } };
}

async function connect(s, credential) {
  const href = await ready(s);
  if (!href) return false;
  await inject(s, href, "guard");
  const auth = await authenticate("connect", credential, s);
  try {
    if (await ready(s) !== href) return false;
    await inject(s, href, "guard");
    if (!s.approved) {
      if (!deviceKey) {
        await persist(() => browser.storage.local.set({ deviceKey: s.candidate }));
        current(s);
        deviceKey = s.candidate;
      }
      const { id, windowId, capture } = s;
      await persist(() => browser.storage.session?.set({ approval: { id, windowId, capture } }));
      current(s);
      s.approved = true;
      browser.alarms.create(alarm, { periodInMinutes: 1 });
    }
    Object.assign(s, auth);
    return true;
  } finally {
    if (s.token !== auth.token) revoke(auth.token);
  }
}

async function rejectCredential(s) {
  notice = "기기 인증이 거부되었습니다. 새 코드로 연결하세요.";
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
      s.token = undefined;
      if (!await connect(s, deviceKey)) {
        delay = 3000;
        return;
      }
    }
    current(s);
    const { command } = await post("poll", {}, s.token);
    current(s);
    if (command) {
      const outcome = await execute(s, command).catch(() => ({ error: "execution_failed" }));
      current(s);
      await post("result", { id: command.id, ...outcome }, s.token);
    }
    s.retry = 1000;
  } catch (error) {
    if (session !== s) return;
    if (error.message === "denied") return await rejectCredential(s);
    s.token = undefined;
    delay = s.retry;
    s.retry = Math.min(s.retry * 2, 30000);
  } finally {
    s.busy = false;
    if (session === s) s.timer = setTimeout(() => poll(s), delay);
  }
}

async function pair(code, capture) {
  if (session || forgetting) return;
  if (!deviceKey && !hex64(code)) return "서버에서 발급한 64자리 코드를 확인하세요.";
  notice = "";
  const s = session = newSession({}, capture);
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    current(s);
    if (!tab?.url || !checkLocation(tab.url)) throw new Error("unsafe_tab");
    s.id = tab.id;
    s.windowId = tab.windowId;
    const key = deviceKey || await sign(await importKey(code), "safari-qa-device-v1");
    current(s);
    s.candidate = key;
    if (!await connect(s, key)) throw new Error("unsafe_tab");
    delete s.candidate;
    void poll(s);
  } catch (error) {
    if (session !== s) return;
    if (error.message === "denied") return rejectCredential(s);
    await release(s);
    return "연결 실패. 테스트 탭의 권한과 서버 실행 상태를 확인하세요.";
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
      catch { notice = "로컬 인증은 삭제했습니다. 서버에서도 safari_disconnect를 실행하세요."; }
    }
  } finally {
    forgetting = false;
  }
}

async function restore() {
  const { deviceKey: key } = await browser.storage.local.get("deviceKey");
  if (!hex64(key)) return;
  deviceKey = key;
  const approval = (await browser.storage.session?.get("approval"))?.approval;
  if (!Number.isInteger(approval?.id) || !Number.isInteger(approval.windowId)) return;
  session = newSession(approval, approval.capture);
  session.approved = true;
  void poll(session);
}
const restored = restore();

browser.runtime.onMessage.addListener(async (request, sender) => {
  if (sender.id !== browser.runtime.id || sender.url !== browser.runtime.getURL("popup.html") ||
      sender.tab) return;
  await restored;
  let error;
  if (request.type === "pair") error = await pair(request.code, request.capture);
  if (request.type === "release") await release(session);
  if (request.type === "disconnect") await forget();
  return { connected: !!session?.token && session.expiresAt > Date.now(), trusted: !!deviceKey,
    approved: !!session?.approved, capture: !!session?.capture,
    expiresAt: session?.expiresAt, error: error || notice };
});

browser.alarms.onAlarm.addListener(async ({ name }) => {
  await restored;
  if (name === alarm && session) void poll(session);
});
browser.tabs.onRemoved.addListener(async id => {
  await restored;
  if (id === session?.id) await release(session);
});
browser.tabs.onUpdated.addListener(async (id, change) => {
  await restored;
  if (id !== session?.id) return;
  const s = session;
  if (change.url || change.status) s.epoch++;
  if (change.url && !checkLocation(change.url)) await release(s);
  else if (change.status === "complete" || change.url) {
    void ready(s).then(href => href && inject(s, href, "guard")).catch(() => {});
  }
});
browser.tabs.onActivated.addListener(({ windowId }) => {
  if (windowId === session?.windowId) session.epoch++;
});
browser.windows.onFocusChanged.addListener(() => {
  if (session) session.epoch++;
});
