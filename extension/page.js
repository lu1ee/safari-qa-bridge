// These functions are serialized by scripting.executeScript. Keep them self-contained.
function siteOrigin(href) {
  try {
    const url = new URL(href);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.origin.length > 512 || url.hostname.includes("*") ||
        (loopback && url.port === "47831") ||
        !(url.protocol === "https:" || (loopback && url.protocol === "http:"))) return null;
    return url.origin;
  } catch { return null; }
}

function checkLocation(href, origin = "http://localhost:3000") {
  try {
    const url = new URL(href);
    const path = decodeURIComponent(url.pathname + url.search + url.hash);
    return !!origin && siteOrigin(href) === origin &&
      !/%[0-9a-f]{2}|login|log[-_ ]?in|sign[-_ ]?(in|up|out)|register|\b(?:oauth2?|auth)(?:\b|entication)|password|account|profile|settings|checkout|payment|purchase|billing|wallet|subscribe|order|token|secret|로그인|결제|회원가입/i.test(path);
  } catch {
    return false;
  }
}

function runOnPage(action, selector, expectedHref, text = "", ticket = "", allowBackground = false, approvedOrigin = "http://localhost:3000") {
  const invalid = { error: "approval_invalid" };
  const foregroundRequired = { error: "foreground_required" };
  const foreground = () => allowBackground === false && document.visibilityState === "visible";
  const approving = action === "approve";
  const pending = globalThis.__qaPending;
  if (approving || ["click", "fill", "key", "hover", "cancel"].includes(action)) {
    delete globalThis.__qaPending;
    if (pending) clearTimeout(pending.timer);
  }
  if (action === "cancel") return { result: { ok: true } };

  const controls = "button,[role=button],[role=tab],a[href],[role=link],summary";
  const fields = "input,textarea";
  const visible = el => el.isConnected && el.getClientRects().length > 0 &&
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const blocked = /log[-_ ]?in|sign[-_ ]?(in|up)|password|passcode|one[-_ ]?time|otp|credit[-_ ]?card|card[-_ ]?(number|holder|expiry)|\b(?:cc-|cvc|cvv|pin\b)|security code|secret|token|로그인|비밀번호|인증번호|카드\s*(번호|정보)|회원가입/i;
  const danger = /delete|remove|erase|destroy|cancel|reset|discard|unsubscribe|subscribe|purchase|checkout|payment|\bpay\b|buy|(?<![a-z])order|billing|wallet|donate|charge|transfer|upgrade|unlock|account|profile|settings|sign[-_ ]?out|logout|save|update|change|apply|submit|publish|\bpost\b|send|share|upload|confirm|accept|agree|invite|disconnect|revoke|disable|enable|install|삭제|제거|탈퇴|초기화|취소|결제|구매|주문|충전|송금|구독|해지|계정|프로필|설정|로그아웃|변경|수정|저장|등록|게시|전송|보내기|공유|업로드|제출|확인|동의|승인|신청|해제/i;
  // Generic verbs in a page title need context. Keep the stricter rule on the target itself.
  const sensitiveTitle = /delete|erase|destr(?:oy|uction)|refund|subscription|purchase|checkout|payment|billing|wallet|account|profile|settings|transfer|삭제|탈퇴|환불|구독|결제|구매|계정|프로필|설정|송금/i;
  const attrs = el => ["id", "name", "aria-label", "title", "placeholder", "autocomplete",
    "data-testid", "data-qa", "class", "onclick"].map(name => el.getAttribute(name) || "").join(" ");
  const fieldLabel = el => [...(el.labels || [])].map(label => label.innerText).join(" ");
  const fieldInfo = el => attrs(el) + " " + fieldLabel(el);
  const editable = el => el.tagName === "TEXTAREA" ||
    (el.tagName === "INPUT" && ["text", "search"].includes(el.type));
  const unavailable = el => el.closest("[disabled],[aria-disabled=true],[inert],[hidden],[aria-hidden=true]") ||
    el.matches(":disabled") || el.readOnly;

  function protectedScreen() {
    if (location.href !== expectedHref || location.origin !== approvedOrigin ||
        window !== window.top || !safeDestination(location.href)) return true;
    if (document.querySelector('input[type=password],[data-sensitive],[data-private]') ||
        [...document.querySelectorAll('iframe,frame,object,embed,[contenteditable]:not([contenteditable="false"])')].some(visible) ||
        blocked.test(document.title) || /checkout|payment|결제/i.test(document.title) ||
        [...document.querySelectorAll('h1,[role=dialog],dialog[open]')].some(el =>
          blocked.test(el.innerText) || /checkout|payment|결제/i.test(el.innerText))) return true;
    return [...document.querySelectorAll(fields)].some(el => visible(el) &&
      ((!editable(el) && !["range", "checkbox", "radio", "button", "submit", "reset"].includes(el.type)) ||
       blocked.test(fieldInfo(el)) || /email|phone|address|birth|주민|전화|주소|이메일/i.test(fieldInfo(el)) ||
       !["", "off", "on"].includes(el.getAttribute("autocomplete") || "")));
  }

  if (protectedScreen()) return approving ? invalid : { blocked: true };
  if (!foreground() && (allowBackground !== true || !["visible", "hidden"].includes(document.visibilityState) ||
      approving || ["captureGuard", "hover", "key"].includes(action))) return foregroundRequired;
  if (approving && (!pending || pending.ticket !== ticket || pending.href !== expectedHref ||
      pending.expires <= Date.now() || !["click", "key"].includes(pending.action))) return invalid;
  if (action === "guard") return { ok: true };
  if (action === "captureGuard") {
    return list(true).some(el => el.value) ? { error: "capture_not_allowed" } : { ok: true };
  }
  if (action === "video") {
    return { result: [...document.querySelectorAll("video")].slice(0, 20).map(video => ({
      time: video.currentTime, paused: video.paused, width: video.videoWidth,
      duration: Number.isFinite(video.duration) ? video.duration : null
    })) };
  }

  function label(el) {
    const value = (el.getAttribute("aria-label") || (editable(el) ?
      fieldLabel(el) || el.getAttribute("placeholder") : el.innerText) || el.getAttribute("title") || "").trim();
    return /^[\p{L}\p{M}][\p{L}\p{M} \-]{0,39}$/u.test(value) && !blocked.test(value) ? value : "";
  }

  function safeDestination(raw) {
    try {
      const url = new URL(raw, document.baseURI || location.href);
      const path = decodeURIComponent(url.pathname + url.search + url.hash);
      return ["https:", "http:"].includes(url.protocol) && url.origin === location.origin && !url.username && !url.password &&
        !blocked.test(path) && !/%[0-9a-f]{2}|register|sign[-_ ]?out|\b(?:oauth2?|auth)(?:\b|entication)|checkout|payment|billing|wallet|account|settings|profile|purchase|subscribe|order|결제/i.test(path);
    } catch { return false; }
  }

  function policy(el, fill) {
    const form = el.form || el.closest("form");
    const destination = el.closest("a")?.getAttribute("href");
    const context = el.closest('dialog,[role=dialog],[role=alertdialog]');
    const formInfo = form ? attrs(form) + " " + form.innerText + " " + form.getAttribute("action") : "";
    const info = [attrs(el), fill ? fieldLabel(el) : el.innerText, destination, formInfo,
      context?.innerText, el.getAttribute("formaction")].join(" ");
    if (unavailable(el) || blocked.test(info) || el.closest("[download],[ping],[target]:not([target=_self])") ||
        el.hasAttribute("formtarget") || (form && form.hasAttribute("target")) ||
        [destination, form?.getAttribute("action"), el.getAttribute("formaction")].some(url =>
          url != null && !safeDestination(url))) return { denied: true };
    if (fill) return { denied: !editable(el) || danger.test(info) || sensitiveTitle.test(document.title) };
    if (!el.matches(controls) || editable(el) || el.closest("label") ||
        el.querySelector("input,textarea,select,button,a[href]")) return { denied: true };
    if (form && el.tagName === "BUTTON" && el.type !== "button") return { reason: "폼 제출 또는 초기화" };
    if (danger.test(info) || sensitiveTitle.test(document.title)) return { reason: "결제, 삭제, 전송 또는 상태 변경 가능성" };
    if (el.hasAttribute("onclick") || !label(el)) return { reason: "동작이 명확하지 않은 컨트롤" };
    return {};
  }

  function list(fill) {
    return [...document.querySelectorAll(fill ? fields : controls)]
      .filter(el => el instanceof HTMLElement && visible(el) && (!fill || editable(el)));
  }

  function describe(fill) {
    const elements = list(fill);
    const names = elements.map(label);
    return elements.slice(0, 200).flatMap((el, index) => {
      const { denied, reason } = policy(el, fill);
      if (denied) return [];
      const name = names[index];
      const item = { selector: (fill ? "field:" : "item:") + (index + 1), requiresApproval: !!reason };
      if (name) item.label = name;
      if (name && names.indexOf(name) === names.lastIndexOf(name)) item.labelSelector = "label:" + name;
      return [item];
    });
  }

  if (action === "inspect") {
    return { result: { visibilityState: document.visibilityState, width: innerWidth, height: innerHeight, scrollY,
      pageHeight: document.documentElement.scrollHeight,
      videos: document.querySelectorAll("video").length, controls: describe(false), fields: describe(true) } };
  }
  if (!["click", "fill", "scroll", "approve", "hover", "key"].includes(action)) return { error: "invalid_action" };

  function resolve(value) {
    if (typeof value !== "string" || !value.trim() || value.length > 512) return { error: "unsafe_selector" };
    if (/^(item|field):[1-9][0-9]*$/.test(value)) {
      const el = list(value.startsWith("field:"))[Number(value.split(":")[1]) - 1];
      return el ? { el } : { error: "missing_item" };
    }
    let matches;
    if (value.startsWith("label:") && value.length > 6) {
      matches = list(action === "fill").filter(el => label(el) === value.slice(6));
    } else {
      if (!/^(?:[\w.# >-]|\[(?:data-testid|data-qa|aria-label|role)=["'][\w 가-힣-]+["']\])+$/u.test(value))
        return { error: "unsafe_selector" };
      try { matches = document.querySelectorAll(value); }
      catch { return { error: "invalid_selector" }; }
    }
    return matches.length === 1 ? { el: matches[0] } : { error: "expected_one_match" };
  }

  const simulated = mode => ({ result: { ok: true, simulated: true, mode } });
  function hitTarget(node, hovering = false) {
    const rect = node.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!hit || !node.contains(hit)) return false;
    if (hit === node) return true;
    const owner = hit.closest(controls + ",input,textarea,select");
    return owner === node || (hovering && (!owner || owner.contains(node)));
  }

  function moveFocus(reverse) {
    const candidates = [...document.querySelectorAll(controls + "," + fields)]
      .filter(node => node instanceof HTMLElement && node.tabIndex >= 0 && visible(node) &&
        !policy(node, editable(node)).denied && hitTarget(node))
      .sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));
    if (!candidates.length) return { error: "no_focus_target" };
    if (reverse) candidates.reverse();
    const index = candidates.indexOf(document.activeElement);
    const next = candidates[(index + 1) % candidates.length];
    next.focus({ preventScroll: true });
    if (!foreground()) return foregroundRequired;
    if (protectedScreen()) return { blocked: true };
    if (document.activeElement !== next || !visible(next) || next.tabIndex < 0 ||
        policy(next, editable(next)).denied || !hitTarget(next)) return { error: "unsafe_key" };
    return simulated("focus");
  }

  function hover(next) {
    const previous = globalThis.__qaHover instanceof HTMLElement ? globalThis.__qaHover : null;
    const unsafe = { error: "unsafe_hover" };
    function allowed(node) {
      if (!visible(node) || unavailable(node) || !hitTarget(node, true)) return false;
      const interactive = controls + ",input,textarea,select";
      const owner = node.matches(interactive) ? node : node.closest(interactive);
      return owner ? !policy(owner, editable(owner)).denied : !blocked.test(attrs(node));
    }
    if (next && !allowed(next)) return unsafe;
    if (previous === next) return simulated("pointer-events");
    delete globalThis.__qaHover;
    function dispatch(node, relatedTarget, types) {
      for (const type of types) {
        if (!foreground()) return foregroundRequired;
        if (protectedScreen()) return { blocked: true };
        if (!allowed(node)) return unsafe;
        const rect = node.getBoundingClientRect();
        const EventType = type.startsWith("pointer") ? PointerEvent : MouseEvent;
        const bubbles = type.endsWith("over") || type.endsWith("out");
        node.dispatchEvent(new EventType(type, {
          bubbles, cancelable: bubbles, composed: bubbles, relatedTarget,
          clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
          view: window, pointerType: "mouse", pointerId: 1, isPrimary: true
        }));
      }
    }
    if (previous?.isConnected && allowed(previous)) {
      const error = dispatch(previous, next, ["pointerout", "pointerleave", "mouseout", "mouseleave"]);
      if (error) return error;
    }
    if (next) {
      const error = dispatch(next, previous || null, ["pointerover", "pointerenter", "mouseover", "mouseenter"]);
      if (error) return error;
    }
    if (!foreground()) return foregroundRequired;
    if (protectedScreen()) return { blocked: true };
    if (next && next.isConnected) globalThis.__qaHover = next;
    return simulated("pointer-events");
  }

  if (action === "hover" && selector === "none") return hover(null);
  if (action === "key") {
    if (selector === "Tab" || selector === "Shift+Tab") return moveFocus(selector === "Shift+Tab");
    if (selector !== "Enter") return { error: "invalid_key" };
  }
  const enter = action === "key" || (approving && pending.action === "key");
  const target = approving ? pending : enter ? { el: document.activeElement } : resolve(selector);
  const { el, error } = target;
  if (error) return { error };
  if (enter && (!(el instanceof HTMLElement) || document.activeElement !== el ||
      !el.matches(controls) || editable(el))) return approving ? invalid : { error: "unsafe_key" };
  if (!(el instanceof HTMLElement) || !visible(el)) return approving ? invalid : { error: "hidden" };
  if (action === "hover") return hover(el);
  if (action === "scroll") {
    el.scrollIntoView({ block: "center", behavior: "instant" });
    return { result: { ok: true } };
  }

  const fill = action === "fill";
  const { denied, reason } = policy(el, fill);
  if (reason && !foreground()) return foregroundRequired;
  if (denied || !hitTarget(el)) return approving ? invalid : { error: fill ? "unsafe_fill" : enter ? "unsafe_key" : "unsafe_click" };
  if (fill) {
    if (typeof text !== "string") return { error: "unsafe_fill" };
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { result: { ok: true } };
  }
  if (!reason && !approving) {
    el.click();
    return enter ? simulated("click") : { result: { ok: true } };
  }
  if (!reason || !ticket) return approving ? invalid : { error: "approval_required" };
  return confirmClick();

  async function confirmClick() {
    const form = el.form || el.closest("form");
    const parent = el.parentElement;
    const context = el.closest('dialog,[role=dialog],[role=alertdialog]') || form || parent;
    const snapshot = () => JSON.stringify([location.href, document.baseURI, el.outerHTML,
      document.title, context?.innerText, context?.id, form?.outerHTML,
      Array.from(form?.elements || [], field => [field.outerHTML, field.value, field.checked,
        Array.from(field.selectedOptions || [], option => option.value)])]);
    const state = snapshot();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));
    const fingerprint = new Uint8Array(digest).join(".");
    if (!foreground()) return foregroundRequired;
    const current = policy(el, false);
    if ((enter && document.activeElement !== el) || protectedScreen() || !visible(el) || !hitTarget(el) ||
        current.denied || current.reason !== reason ||
        state !== snapshot() || parent !== el.parentElement || form !== (el.form || el.closest("form"))) return invalid;
    if (approving) {
      if (pending.fingerprint !== fingerprint || pending.parent !== parent || pending.form !== form ||
          pending.context !== context || pending.expires <= Date.now()) return invalid;
      el.click();
      return enter ? simulated("click") : { result: { ok: true } };
    }
    return remember({ action, ticket, el, form, parent, context, fingerprint, href: expectedHref,
      expires: Date.now() + 45000 });
  }

  // Retain only the digest of form state. The timer must not close over raw form data.
  function remember(entry) {
    globalThis.__qaPending = entry;
    entry.timer = setTimeout(() => {
      if (globalThis.__qaPending === entry) delete globalThis.__qaPending;
    }, 45000);
    return { approval: { label: label(el) || "이름 없는 컨트롤", reason } };
  }
}
