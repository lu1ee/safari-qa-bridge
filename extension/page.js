// These functions are serialized by scripting.executeScript. Keep them self-contained.
function checkLocation(href) {
  try {
    const url = new URL(href);
    const path = decodeURIComponent(url.pathname + url.search + url.hash);
    return url.origin === "http://localhost:3000" && !url.username && !url.password &&
      !/%[0-9a-f]{2}|login|log[-_ ]?in|sign[-_ ]?(in|up|out)|register|\b(?:oauth2?|auth)(?:\b|entication)|password|account|profile|settings|checkout|payment|purchase|billing|wallet|subscribe|order|token|secret|로그인|결제|회원가입/i.test(path);
  } catch {
    return false;
  }
}

function runOnPage(action, selector, expectedHref) {
  if (location.href !== expectedHref || location.origin !== "http://localhost:3000" ||
      window !== window.top || document.visibilityState !== "visible") return { blocked: true };
  const sensitive = 'iframe,frame,object,embed,textarea,[contenteditable]:not([contenteditable="false"]),input:not([type=hidden]):not([type=range]):not([type=checkbox]):not([type=radio]):not([type=search]),input[autocomplete]:not([autocomplete=off]),[data-sensitive],[data-private]';
  const unsafe = /log[-_ ]?in|sign[-_ ]?(in|up|out)|checkout|payment|purchase|password|credit card|billing|delete|subscribe|unlock|buy|로그인|결제|삭제|구매|비밀번호|구독/i;
  const visible = el => el.getClientRects().length > 0 &&
    el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  if (document.querySelector('input[type=password],[data-sensitive],[data-private]') ||
      [...document.querySelectorAll(sensitive)].some(visible) || unsafe.test(document.title) ||
      [...document.querySelectorAll('h1,[role=dialog],dialog[open]')].some(el => unsafe.test(el.innerText)))
    return { blocked: true };

  if (action === "guard") return { ok: true };
  if (action === "video") {
    return { result: [...document.querySelectorAll("video")].slice(0, 20).map(video => ({
      time: video.currentTime, paused: video.paused, width: video.videoWidth,
      duration: Number.isFinite(video.duration) ? video.duration : null
    })) };
  }
  const approved = /^(?:play|pause|mute|unmute|previous|prev|next|close|back|forward|home|refresh|재생|일시정지|일시 정지|음소거|음소거 해제|이전|다음|닫기)$/i;
  function safeLabel(el) {
    if (!el.matches('button,[role="button"],[role="tab"]') ||
        el.closest('a,form,[disabled],[aria-disabled=true],[inert],[hidden],[aria-hidden=true]') ||
        el.form || el.hasAttribute("formaction") || el.hasAttribute("onclick")) return null;
    const labels = [el.innerText, el.getAttribute("aria-label"), el.title,
      el.getAttribute("data-testid"), el.getAttribute("data-qa")].map(x => (x || "").trim());
    if (labels.some(x => unsafe.test(x))) return null;
    return approved.test(labels[0]) ? labels[0] : null;
  }
  if (action === "inspect") {
    const controls = [...document.querySelectorAll('button,[role=button],[role=tab]')]
      .slice(0, 200).filter(el => el.getClientRects().length).map(safeLabel).filter(Boolean);
    return { result: { width: innerWidth, height: innerHeight, scrollY,
      pageHeight: document.documentElement.scrollHeight,
      videos: document.querySelectorAll("video").length, controls } };
  }
  if (action !== "click" && action !== "scroll") return { error: "invalid_action" };
  if (action === "click" && typeof selector === "string" && selector.startsWith("label:")) {
    const label = selector.slice(6);
    const controls = [...document.querySelectorAll('button,[role=button],[role=tab]')]
      .filter(el => visible(el) && safeLabel(el) === label);
    if (controls.length !== 1) return { error: "expected_one_match" };
    return click(controls[0]);
  }
  if (action === "scroll" && /^item:[1-9][0-9]*$/.test(selector)) {
    const items = [...document.querySelectorAll('button,[role=button]')].filter(visible);
    const item = items[Number(selector.slice(5)) - 1];
    if (!item) return { error: "missing_item" };
    item.scrollIntoView({ block: "center", behavior: "instant" });
    return { result: { ok: true } };
  }
  // Exclude CSS pseudo-classes and attribute probes for secrets, URLs and input values.
  if (typeof selector !== "string" || !selector.trim() || selector.length > 512 ||
      !/^(?:[\w.# >-]|\[(?:data-testid|data-qa|aria-label|role)=["'][\w 가-힣-]+["']\])+$/u.test(selector))
    return { error: "unsafe_selector" };
  let matches;
  try { matches = document.querySelectorAll(selector); }
  catch { return { error: "invalid_selector" }; }
  if (matches.length !== 1) return { error: "expected_one_match" };
  const el = matches[0];
  if (!(el instanceof HTMLElement) || !el.getClientRects().length) return { error: "hidden" };
  if (action === "scroll") {
    el.scrollIntoView({ block: "center", behavior: "instant" });
    return { result: { ok: true } };
  }
  return click(el);
  function click(el) {
    const rect = el.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    if (!safeLabel(el) || !hit || !el.contains(hit) || hit.closest("a,input,select,textarea") ||
        !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
      return { error: "unsafe_click" };
    el.click();
    return { result: { ok: true } };
  }
}
