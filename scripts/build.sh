#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p 'require("./extension/manifest.json").version')
configuration=${CONFIGURATION:-Debug}
options=()
if [[ "$configuration" == Release ]]; then
  options+=(DEPLOYMENT_POSTPROCESSING=YES STRIP_INSTALLED_PRODUCT=YES STRIP_STYLE=non-global)
fi
out=$(mktemp -d "${TMPDIR:-/tmp}/SafariQA.XXXXXX")
echo "검증 폴더 $out"
xcrun safari-web-extension-packager "$PWD/extension" --project-location "$out" \
  --app-name SafariQABridge --bundle-identifier local.qa.SafariQABridge \
  --macos-only --swift --copy-resources --no-open --no-prompt
xcodebuild -quiet -project "$out/SafariQABridge/SafariQABridge.xcodeproj" \
  -scheme SafariQABridge -destination "platform=macOS,arch=$(uname -m)" -configuration "$configuration" -derivedDataPath "$out/build" \
  MARKETING_VERSION="$version" CODE_SIGNING_ALLOWED=NO ${options[@]+"${options[@]}"} build
echo "서명 없는 빌드 검증 완료"
