// Serialized into the page's MAIN world. Treat its response as untrusted in the extension.
function runDiagnostics(operation, expectedHref, approvedOrigin) {
  "use strict";
  if (approvedOrigin === undefined) approvedOrigin = "http://localhost:3000";
  const unavailable = { error: "diagnostics_unavailable" };
  const inactive = { active: false, events: [] };
  const key = Symbol.for("safari-qa-bridge.diagnostics.v1");
  let cleanup;
  try {
    if (window !== window.top || location.origin !== approvedOrigin ||
        !["start", "read", "keepalive", "stop", "clear"].includes(operation)) return unavailable;
    const previous = Object.getOwnPropertyDescriptor(window, key);
    if (previous) {
      if (previous.writable !== false || previous.enumerable || !previous.configurable ||
          typeof previous.value !== "function" || previous.value.name !== "qaDiagnostics") return unavailable;
      if (operation === "stop") return previous.value("stop");
      if (location.href !== expectedHref) {
        previous.value("stop");
        return unavailable;
      }
      return previous.value(operation);
    }
    if (operation !== "start") return inactive;
    if (location.href !== expectedHref || !safeScreen()) return unavailable;

    // Keep only a change detector between injections. Commands always check the exact URL above.
    const route = routeId();
    expectedHref = undefined;
    const events = [];
    const undo = [];
    const started = performance.now();
    let since = started;
    let expires = started + 30000;
    let active = true;

    function stop() {
      if (!active) return;
      active = false;
      events.length = 0;
      for (const remove of undo.reverse()) {
        try { remove(); } catch { /* A page may have replaced or locked a hook. */ }
      }
      undo.length = 0;
    }
    cleanup = stop;

    function current() {
      if (!active) return false;
      try {
        if (performance.now() < expires && route === routeId() && safeScreen() &&
            Object.getOwnPropertyDescriptor(window, key)?.value === qaDiagnostics) return true;
      } catch { /* Fail closed if the page cannot be inspected. */ }
      stop();
      return false;
    }

    function qaDiagnostics(action) {
      if (action === "stop") stop();
      if (!current()) return { active: false, events: [] };
      expires = performance.now() + 30000;
      if (action === "clear") {
        events.length = 0;
        since = performance.now();
        observer.takeRecords?.();
      }
      return { active: true, events: action === "read" ? events.map(event => ({ ...event })) : [] };
    }

    function record(kind, category = "other", status = null, duration = null) {
      if (!active) return;
      if (events.length === 100) events.shift();
      events.push({ kind, at: millis(performance.now() - started), category, status, duration });
    }
    function listen(type, callback) {
      window.addEventListener(type, callback);
      undo.push(() => window.removeEventListener(type, callback));
    }
    Object.defineProperty(window, key, { configurable: true, value: qaDiagnostics });
    undo.push(() => {
      if (Object.getOwnPropertyDescriptor(window, key)?.value === qaDiagnostics) delete window[key];
    });
    const timer = setInterval(current, 1000);
    undo.push(() => clearInterval(timer));
    listen("pagehide", stop);
    if (window.navigation?.addEventListener) {
      window.navigation.addEventListener("currententrychange", current);
      undo.push(() => window.navigation.removeEventListener("currententrychange", current));
    }
    listen("popstate", current);
    listen("hashchange", current);
    listen("error", () => { if (current()) record("error"); });
    listen("unhandledrejection", () => { if (current()) record("rejection"); });

    const target = window.console;
    for (const method of ["error", "warn"]) {
      const original = target[method];
      if (typeof original !== "function") throw new Error();
      function wrapped(...args) {
        try {
          if (current()) {
            // RegExp legacy statics can retain the last matched input in the page.
            const hydration = args.some(arg => {
              if (typeof arg !== "string") return false;
              const lower = arg.toLowerCase();
              return lower.includes("hydration") || lower.includes("hydrate") || lower.includes("hydrating");
            });
            record("console_" + method, hydration ? "hydration" : "other");
          }
        } catch { /* Never change the original call's result or exception. */ }
        return Reflect.apply(original, this, args);
      }
      target[method] = wrapped;
      undo.push(() => { if (target[method] === wrapped) target[method] = original; });
    }

    const observer = new PerformanceObserver(list => {
      if (!current()) return;
      for (const entry of list.getEntries()) {
        if (entry.entryType !== "resource" || !Number.isFinite(entry.startTime) || entry.startTime < since) continue;
        const status = entry.responseStatus;
        record("resource", categoryFor(entry.initiatorType),
          Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
          Number.isFinite(entry.duration) ? millis(entry.duration) : null);
      }
    });
    undo.push(() => observer.disconnect());
    observer.observe({ entryTypes: ["resource"] });
    return qaDiagnostics("start");
  } catch {
    cleanup?.();
    return unavailable;
  }

  function millis(value) {
    return Math.max(0, Math.min(86400000, Math.round(value)));
  }

  function categoryFor(type) {
    switch (type) {
      case "script": return "script";
      case "css": case "link": return "style";
      case "img": case "image": return "image";
      case "fetch": return "fetch";
      case "xmlhttprequest": return "xhr";
      case "video": case "audio": return "media";
      default: return "other";
    }
  }

  function routeId() {
    let id = 2166136261;
    for (const char of location.href) id = Math.imul(id ^ char.codePointAt(0), 16777619);
    return id;
  }

  // Mirror page.js protectedScreen inside the serialized function.
  function safeScreen() {
    const fields = "input,textarea";
    const visible = el => el.isConnected && el.getClientRects().length > 0 &&
      el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
    const blocked = /log[-_ ]?in|sign[-_ ]?(in|up)|password|passcode|one[-_ ]?time|otp|credit[-_ ]?card|card[-_ ]?(number|holder|expiry)|\b(?:cc-|cvc|cvv|pin\b)|security code|secret|token|로그인|비밀번호|인증번호|카드\s*(번호|정보)|회원가입/i;
    const attrs = el => ["id", "name", "aria-label", "title", "placeholder", "autocomplete",
      "data-testid", "data-qa", "class", "onclick"].map(name => el.getAttribute(name) || "").join(" ");
    const fieldLabel = el => [...(el.labels || [])].map(label => label.innerText).join(" ");
    const fieldInfo = el => attrs(el) + " " + fieldLabel(el);
    const editable = el => el.tagName === "TEXTAREA" ||
      (el.tagName === "INPUT" && ["text", "search"].includes(el.type));
    if (window !== window.top || location.origin !== approvedOrigin) return false;
    try {
      const url = new URL(location.href);
      const path = decodeURIComponent(url.pathname + url.search + url.hash);
      if (url.username || url.password ||
        blocked.test(path) || /%[0-9a-f]{2}|register|sign[-_ ]?out|\b(?:oauth2?|auth)(?:\b|entication)|checkout|payment|billing|wallet|account|settings|profile|purchase|subscribe|order|결제/i.test(path)) return false;
    } catch { return false; }
    if (document.querySelector('input[type=password],[data-sensitive],[data-private]') ||
        [...document.querySelectorAll('iframe,frame,object,embed,[contenteditable]:not([contenteditable="false"])')].some(visible) ||
        blocked.test(document.title) || /checkout|payment|결제/i.test(document.title) ||
        [...document.querySelectorAll('h1,[role=dialog],dialog[open]')].some(el =>
          blocked.test(el.innerText) || /checkout|payment|결제/i.test(el.innerText))) return false;
    return ![...document.querySelectorAll(fields)].some(el => visible(el) &&
      ((!editable(el) && !["range", "checkbox", "radio", "button", "submit", "reset"].includes(el.type)) ||
       blocked.test(fieldInfo(el)) || /email|phone|address|birth|주민|전화|주소|이메일/i.test(fieldInfo(el)) ||
       !["", "off", "on"].includes(el.getAttribute("autocomplete") || "")));
  }
}
