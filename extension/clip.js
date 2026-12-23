// Only the extension popup can create a clip. Never persist a clip or its consent.
function endClip(s, discard = false) {
  const clip = s?.clip;
  if (!clip) return;
  if (clip.active) void browser.action?.setBadgeText?.({ text: "" }).catch(() => {});
  clip.active = false;
  clearTimeout(clip.timer);
  if (discard || !clip.frames.length) {
    clearTimeout(clip.expiry);
    delete s.clip;
  }
}

function clipState(s) {
  if (s?.clip && Date.now() >= s.clip.until) endClip(s, true);
  if (s?.clip?.active && !canCapture(s, s.clip)) endClip(s);
  return { active: !!s?.clip?.active, frames: s?.clip?.frames.length || 0 };
}

function canCapture(s, clip) {
  return s === session && s.clip === clip && clip.active && s.capture && s.approved &&
    s.token && s.token === clip.token && s.expiresAt > Date.now() &&
    Date.now() - s.lastContact < 15000 && Date.now() - clip.start < 10000 &&
    s.epoch === clip.epoch && s.focus === clip.focus;
}

async function sampleClip(s, clip) {
  if (s.clip !== clip || !clip.active) return;
  try {
    if (!canCapture(s, clip)) return endClip(s);
    const auth = await post("check", {}, clip.token);
    if (s.clip !== clip || !clip.active) return;
    if (auth.ok !== true || !canCapture(s, clip)) return endClip(s, true);
    const { result } = await execute(s, { action: "screenshot" }, clip);
    if (s.clip !== clip || !clip.active) return;
    if (!result || !canCapture(s, clip) || clip.size + result.data.length > 7800000)
      return endClip(s);
    clip.frames.push({ at: Date.now() - clip.start, data: result.data });
    clip.size += result.data.length;
    if (clip.frames.length >= 20) return endClip(s);
    clip.timer = setTimeout(() => sampleClip(s, clip), 500);
  } catch {
    if (s.clip === clip) endClip(s, true);
  }
}

async function startClip(s) {
  if (!s?.approved || !s.capture || !s.token || s.clip || pendingAction(s) || s.executing)
    return "clip_unavailable";
  const start = Date.now();
  const clip = s.clip = { active: true, start, until: start + 120000, frames: [], size: 0,
    token: s.token, epoch: s.epoch, focus: s.focus };
  void browser.action?.setBadgeText?.({ text: "REC" }).catch(() => {});
  clip.expiry = setTimeout(() => { if (s.clip === clip) endClip(s, true); }, 120000);
  await sampleClip(s, clip);
  if (s.clip !== clip || !clip.frames.length) return "clip_unavailable";
}

function clipCommand(s, args) {
  if (!args || Object.keys(args).length !== 1 ||
      !["status", "stop", "save", "discard"].includes(args.operation))
    return { error: "invalid_action" };
  const state = clipState(s);
  if (args.operation === "save") {
    if (!s.capture || !state.frames || state.active || s.clip.token !== s.token)
      return { error: "clip_unavailable" };
    const frames = s.clip.frames;
    endClip(s, true);
    return { result: { frames } };
  }
  if (args.operation !== "status") endClip(s, args.operation === "discard");
  return { result: clipState(s) };
}
