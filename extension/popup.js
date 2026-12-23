const form = document.querySelector("form");
const code = document.querySelector("#code");
const background = document.querySelector("#background");
const capture = document.querySelector("#capture");
const diagnostics = document.querySelector("#diagnostics");
const release = document.querySelector("#release");
const stopButton = document.querySelector("#stop");
const state = document.querySelector("#state");
const message = document.querySelector("#message");
const approval = document.querySelector("#approval");
const decision = document.querySelector("#decision");
const errors = {
  clip_unavailable: "승인한 탭을 앞으로 가져오고 입력 내용을 비운 뒤 연결 상태를 확인하세요.",
  tab_changed: "탭이나 접근 권한이 바뀌었습니다. 테스트 탭에서 다시 승인하세요.",
  protected_screen: "보호 화면이나 프레임이 열려 있습니다. 일반 페이지에서 승인하세요.",
  device_denied: "기기 인증이 거부되었습니다. 새 코드로 연결하세요.",
  invalid_code: "서버에서 발급한 64자리 코드를 확인하세요.",
  safari_disconnect_required: "로컬 인증을 삭제했습니다. 서버에서 safari_disconnect를 실행하세요.",
  loading: "페이지 로딩이 끝난 후 다시 승인하세요.",
  unsupported_tab: "localhost:3000의 일반 화면에서 이 탭에 대한 접근을 허용하세요.",
  not_ready: "Safari 창을 앞에 두고 현재 탭에서 다시 승인하세요.",
  invalid_server: "서버 인증 응답을 확인하지 못했습니다. 확장과 서버 버전을 확인하세요.",
  bridge_error: "서버에서 연결을 거절했습니다. 기존 기기 등록과 버전을 확인하세요.",
  connection_failed: "로컬 서버와 연결하지 못했습니다. 서버 실행 상태와 로컬 네트워크 접근 권한을 확인하세요."
};
let pending;
let busy = false;
let revision = 0;

function showApproval(next, result) {
  const previous = pending;
  pending = next;
  approval.hidden = !pending;
  document.querySelector("#summary").hidden = !!pending;
  if (pending && pending.ticket !== previous?.ticket) {
    // A press started on the old buttons must never confirm a replacement request.
    for (const type of ["reject", "approve"]) {
      const old = document.querySelector("#" + type);
      const button = old.cloneNode(true);
      button.disabled = false;
      button.addEventListener("click", () => update(type, next.ticket));
      old.replaceWith(button);
    }
    document.querySelector("#action").textContent = ({
      click: "클릭 요청", fill: "입력 요청", key: "Enter로 실행 요청 (모의)"
    })[pending.action];
    document.querySelector("#target").textContent = "탭 " + pending.tabId + " · " + pending.label;
    document.querySelector("#reason").textContent = pending.reason;
  }
  if (pending) {
    document.querySelector("#remaining").textContent =
      Math.max(0, Math.ceil((pending.expiresAt - Date.now()) / 1000)) + "초 남음";
  }
  if (result || (previous && !pending)) {
    decision.textContent = ({
      approved: "요청한 동작을 한 번 실행했습니다.",
      rejected: "요청을 거절했습니다.",
      failed: "실행 결과를 확인할 수 없습니다. 탭 상태를 확인하세요.",
      invalid: "요청이 만료되었거나 대상, 탭 또는 연결 상태가 바뀌었습니다."
    })[result || "invalid"];
  } else if (pending && pending.ticket !== previous?.ticket) {
    decision.textContent = "";
  }
}

async function update(type, ticket) {
  if (busy) return;
  const current = ++revision;
  busy = type !== "status";
  const buttons = document.querySelectorAll("button");
  if (type !== "status") buttons.forEach(button => button.disabled = true);
  try {
    const request = { type };
    if (ticket) request.ticket = ticket;
    if (type === "pair" || type === "release" || type === "disconnect") decision.textContent = "";
    if (type === "pair") {
      request.code = code.value.trim();
      request.background = background.checked;
      request.capture = capture.checked;
      request.diagnostics = diagnostics.checked;
      diagnostics.checked = false;
      code.value = "";
      message.textContent = "연결 중…";
    }
    const status = await browser.runtime.sendMessage(request);
    if (current !== revision) return;
    const { connected, trusted, approved, error } = status;
    showApproval(status.pending, status.decision);
    const clip = status.clip || {};
    document.querySelector("#clip").hidden = !connected || !status.capture || !!status.pending;
    document.querySelector("#clipStart").hidden = clip.active || !!clip.frames;
    document.querySelector("#clipStop").hidden = !clip.active;
    document.querySelector("#clipDiscard").hidden = !clip.active && !clip.frames;
    document.querySelector("#clipState").textContent = error === "clip_unavailable" ? errors[error]
      : clip.active ? "● 녹화 중 · " + clip.frames + "장"
      : clip.frames ? "녹화 중지 · " + clip.frames + "장. 시작 후 2분 안에 AI에 로컬 저장을 요청하세요."
      : "보이는 내용을 무음으로 연속 캡처합니다. AI가 이 Mac에 저장할 수 있습니다. 탭을 바꾸면 중지합니다.";
    form.hidden = approved;
    code.disabled = document.querySelector("#first").hidden = trusted;
    release.hidden = !approved;
    stopButton.hidden = !trusted;
    document.body.classList.toggle("connected", connected);
    state.textContent = connected ? "연결됨" : approved ? "재연결 대기" : trusted ? "기기 인증됨" : "미인증";
    if (approved) {
      background.checked = false;
      capture.checked = false;
      const permission = status.capture ? "화면 캡처 허용" : "화면 캡처 차단";
      const diagnosticState = status.collecting ? "진단 수집 중" : status.diagnostics ? "진단 허용 (수집 안 함)" : "진단 차단";
      message.textContent = diagnosticState + " · " + permission + " · " + (status.background
        ? "백그라운드 조작 허용. 캡처나 추가 승인이 필요하면 승인한 탭을 앞으로 가져와 다시 요청하세요."
        : "승인한 탭을 앞으로 가져와야 조작할 수 있습니다.");
    } else if (error || type !== "status" || message.dataset.approved !== "false") {
      message.textContent = errors[error] || (error ? errors.connection_failed : "민감한 정보가 없는 테스트 탭만 승인하세요.");
    }
    message.dataset.approved = String(approved);
  } catch {
    if (current !== revision) return;
    showApproval();
    state.textContent = "확인 실패";
    message.textContent = "팝업을 다시 열어 연결 상태를 확인하세요.";
  } finally {
    if (current === revision) {
      busy = false;
      buttons.forEach(button => button.disabled = false);
    }
  }
}
form.addEventListener("submit", event => {
  event.preventDefault();
  update("pair");
});
for (const action of ["clipStart", "clipStop", "clipDiscard"])
  document.querySelector("#" + action).addEventListener("click", () => update(action));
release.addEventListener("click", () => update("release"));
stopButton.addEventListener("click", () => update("disconnect"));
update("status");
setInterval(() => update("status"), 1000);
