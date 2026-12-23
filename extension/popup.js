const form = document.querySelector("form");
const code = document.querySelector("#code");
const capture = document.querySelector("#capture");
const release = document.querySelector("#release");
const stopButton = document.querySelector("#stop");
const state = document.querySelector("#state");
const message = document.querySelector("#message");
let busy = false;

async function update(type) {
  if (busy) return;
  busy = true;
  const buttons = document.querySelectorAll("button");
  buttons.forEach(button => button.disabled = true);
  try {
    const request = { type };
    if (type === "pair") {
      request.code = code.value.trim();
      request.capture = capture.checked;
      capture.checked = false;
      code.value = "";
      message.textContent = "연결 중…";
    }
    const status = await browser.runtime.sendMessage(request);
    const { connected, trusted, approved, error } = status;
    form.hidden = approved;
    code.disabled = document.querySelector("#first").hidden = trusted;
    release.hidden = !approved;
    stopButton.hidden = !trusted;
    document.body.classList.toggle("connected", connected);
    state.textContent = connected ? "연결됨" : approved ? "재연결 대기" : trusted ? "기기 인증됨" : "미인증";
    if (approved) {
      const permission = status.capture ? "화면 캡처 허용" : "화면 캡처 차단";
      message.textContent = permission + " · 승인한 탭이 활성화되면 자동으로 연결됩니다.";
    } else if (error || type !== "status" || message.dataset.approved !== "false") {
      message.textContent = error || "민감한 정보가 없는 테스트 탭만 승인하세요.";
    }
    message.dataset.approved = String(approved);
  } catch {
    state.textContent = "확인 실패";
    message.textContent = "팝업을 다시 열어 연결 상태를 확인하세요.";
  } finally {
    busy = false;
    buttons.forEach(button => button.disabled = false);
  }
}
form.addEventListener("submit", event => {
  event.preventDefault();
  update("pair");
});
release.addEventListener("click", () => update("release"));
stopButton.addEventListener("click", () => update("disconnect"));
update("status");
setInterval(() => update("status"), 3000);
