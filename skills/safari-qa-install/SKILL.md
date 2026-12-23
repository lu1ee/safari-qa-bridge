---
name: safari-qa-install
description: macOS Safari QA Bridge 설치, 재설치, 버전 업데이트, MCP 서버 연결 점검을 요청할 때 사용한다. 일반 웹 QA나 다른 Safari 확장 설치에는 사용하지 않는다.
---

# Safari QA Bridge 설치

사용자가 지정한 정식 릴리스를 준비한다. 버전을 지정하지 않으면 최신 정식 릴리스를 쓴다. Safari 탭 승인과 실제 연결을 확인하기 전에는 설치 완료로 보고하지 않는다.

## 파일 준비

1. macOS에서 Python 3, GitHub CLI, Node.js 22 이상을 확인한다. GitHub는 현재 계정으로 `lu1ee/safari-qa-bridge`를 읽을 수 있어야 한다. 실패 시 다른 계정으로 임의 전환하거나 인증 정보를 출력하지 않는다.
2. 사용자에게 설치나 업데이트를 요청받았다면 이 SKILL.md가 있는 폴더에서 다음 명령을 실행한다. 연결 상태만 묻는 경우에는 다운로드를 생략한다.

   ```sh
   python3 scripts/prepare.py
   ```

   특정 버전은 `--version v0.8.0`처럼 지정한다. 스크립트는 확장 ZIP과 SHA256SUMS.txt를 받고 같은 태그의 확장 소스, manifest 버전, 서버 버전을 대조한다. 고정 경로는 `~/Library/Application Support/Safari QA Bridge/current`다. Finder에서 선택한 `extension` 폴더에 manifest.json이 바로 들어 있다. 업데이트 시 이전 버전은 옆의 backup 폴더에 보관한다. 설치 기록이 없거나 로컬 파일이 바뀐 경우 덮어쓰지 않는다. 테스트할 때만 별도 임시 경로에 `--root /절대/임시경로 --no-finder`를 쓴다.

## 서버와 탭 연결

업데이트할 때는 서버부터 교체한다. 0.7 서버에 0.8 확장을 연결하면 기존 기기 등록이 풀릴 수 있다. 구버전 확장을 비활성화하고 기존 서버를 종료한 다음 새 서버만 실행해 버전을 확인한다. 같은 버전이 확인된 뒤에만 Safari에서 새 확장을 로드한다. 버전 확인이 어렵다면 기존 서버가 종료된 것을 확인하고 방금 검증한 고정 경로에서 서버를 시작한다. 버전 불일치를 인증 초기화로 해결하지 않는다.

- 기존 연결에서 `safari_status`를 확인한다. MCP 초기화 응답의 `serverInfo.version`을 확인할 수 있으면 준비한 버전과 대조한다. status만으로 실행 중인 버전을 추정하지 않는다. `lsof -nP -iTCP:47831 -sTCP:LISTEN`으로 기존 리스너를 파악하고, 사용 중인 서버를 임의 종료하거나 같은 포트로 둘을 띄우지 않는다.
- 필요하면 사용자에게 현재 도구 쪽의 MCP 등록을 안내한다. 이미 등록된 서버는 경로와 버전부터 확인한다. 한 번에 한 클라이언트만 서버를 실행한다. 아래 예시 중 사용할 클라이언트의 명령 하나만 실행한다. 다른 설정을 자동으로 덮어쓰지 않는다. 바뀐 파일은 해당 클라이언트의 서버를 다시 시작한 뒤 적용된다.

  ```sh
  server="$HOME/Library/Application Support/Safari QA Bridge/current/server/index.mjs"
  # Codex
  codex mcp add safari-qa -- "$(command -v node)" "$server"
  # Claude Code
  claude mcp add --scope user --transport stdio safari-qa -- "$(command -v node)" "$server"
  ```

- 사용자가 Safari 설정 → 개발자 → 임시 확장 프로그램 추가에서 준비한 `extension` 폴더를 직접 선택한다. 개발자 탭이 없으면 설정 → 고급에서 웹 개발자용 기능을 켠다. 같은 폴더가 아직 등록돼 있다면 다시 로드하고, 제거됐다면 폴더를 다시 추가한다. [Apple 안내](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension)에 따라 임시 등록은 Safari 종료 시 또는 24시간 뒤 사라진다.
- 기기 인증이 필요하면 사용자가 Mac 터미널에서 `tr -d '\n' < "$HOME/.safari-qa/pair-code" | pbcopy`로 기존 클립보드를 교체하고 직접 팝업에 붙여넣는다. 코드를 대화에 요청하거나 출력하지 않는다. 서버만 기기를 기억하면 먼저 이전 확장 등록을 확인한다. 명시적 승인 없이 `safari_disconnect`, 인증 삭제, 클립보드 변경을 하지 않는다.
- 사용자가 민감한 내용 없는 테스트 탭을 연다. 기본 주소는 `http://localhost:3000`이다. 0.8.0부터 다른 주소는 현재 사이트를 허용한 뒤 별도로 현재 탭을 승인한다. 추가 권한은 요청받은 것만 켠다. 팝업을 닫고 Safari를 앞에 둔 상태에서 `safari_status`의 paired와 origin을 확인한다. 승인한 주소와 일치할 때만 `safari_inspect`로 탭 크기와 컨트롤 수를 확인한다. 막히면 파일 준비, 서버 연결, 탭 승인 중 어느 단계인지와 필요한 조치만 알린다.
