const form = document.querySelector("form");
const code = document.querySelector("#code");
const background = document.querySelector("#background");
const capture = document.querySelector("#capture");
const release = document.querySelector("#release");
const stopButton = document.querySelector("#stop");
const state = document.querySelector("#state");
const message = document.querySelector("#message");
const approval = document.querySelector("#approval");
const decision = document.querySelector("#decision");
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
    document.querySelector("#action").textContent = pending.action === "click" ? "클릭 요청" : "입력 요청";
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
      invalid: "요청이 만료되었거나 탭 또는 연결 상태가 바뀌었습니다."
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
      background.checked = false;
      capture.checked = false;
      code.value = "";
      message.textContent = "연결 중…";
    }
    const status = await browser.runtime.sendMessage(request);
    if (current !== revision) return;
    const { connected, trusted, approved, error } = status;
    showApproval(status.pending, status.decision);
    form.hidden = approved;
    code.disabled = document.querySelector("#first").hidden = trusted;
    release.hidden = !approved;
    stopButton.hidden = !trusted;
    document.body.classList.toggle("connected", connected);
    state.textContent = connected ? "연결됨" : approved ? "재연결 대기" : trusted ? "기기 인증됨" : "미인증";
    if (approved) {
      const permission = status.capture ? "화면 캡처 허용" : "화면 캡처 차단";
      message.textContent = permission + " · " + (status.background
        ? "백그라운드 조작 허용. 캡처나 추가 승인이 필요하면 승인한 탭을 앞으로 가져와 다시 요청하세요."
        : "승인한 탭을 앞으로 가져와야 조작할 수 있습니다.");
    } else if (error || type !== "status" || message.dataset.approved !== "false") {
      message.textContent = error || "민감한 정보가 없는 테스트 탭만 승인하세요.";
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
release.addEventListener("click", () => update("release"));
stopButton.addEventListener("click", () => update("disconnect"));
update("status");
setInterval(() => update("status"), 1000);
