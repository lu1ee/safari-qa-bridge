#!/usr/bin/env python3
"""Stage a verified Safari QA Bridge release without launching or configuring it."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
from zipfile import BadZipFile, ZipFile

REPO = "lu1ee/safari-qa-bridge"
ROOT = Path.home() / "Library/Application Support/Safari QA Bridge"
TAG = re.compile(r"v[0-9]+\.[0-9]+\.[0-9]+")
RECEIPT = ".release.json"


def require(ok, message):
    if not ok:
        raise ValueError(message)


def gh(*args, output=subprocess.PIPE):
    return subprocess.run(["gh", *args], check=True, stdout=output, timeout=100,
                          env={**os.environ, "GH_PROMPT_DISABLED": "1"}).stdout


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def inventory(folder):
    files = {}
    for path in sorted(folder.rglob("*")):
        require(not path.is_symlink(), "설치 폴더 안에 심볼릭 링크가 있습니다.")
        if path.is_dir() or path == folder / RECEIPT:
            continue
        require(path.is_file(), "일반 파일이 아닌 항목을 발견했습니다.")
        files[str(path.relative_to(folder))] = digest(path)
    return files


def check_current(folder):
    require(not folder.is_symlink(), "현재 설치 경로가 심볼릭 링크입니다.")
    if not folder.exists():
        return None
    receipt = folder / RECEIPT
    require(receipt.is_file() and not receipt.is_symlink(), "기존 폴더에 설치 기록이 없어 중단했습니다.")
    saved = json.loads(receipt.read_text())
    require(saved.get("repo") == REPO and TAG.fullmatch(saved.get("tag", "")) and
            saved.get("files") == inventory(folder), "기존 파일이 변경되어 업데이트를 중단했습니다.")
    return saved


def unpack(archive, dest, source=False):
    with ZipFile(archive) as z:
        require(sum(i.file_size for i in z.infolist()) <= 64 * 1024**2, "압축 해제 용량 초과")
        for entry in z.infolist():
            parts = entry.filename.rstrip("/").split("/")
            require(all(p not in ("", ".", "..") and "\\" not in p for p in parts)
                    and not stat.S_ISLNK(entry.external_attr >> 16), "안전하지 않은 ZIP 항목")
            if entry.is_dir():
                continue
            if source:
                if len(parts) < 3 or parts[1] not in ("extension", "server"):
                    continue
                parts = parts[1:]
            path = dest.joinpath(*parts)
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as f:
                f.write(z.read(entry))


def stage(tmp, tag):
    name = f"SafariQABridge-extension-{tag}.zip"
    gh("release", "download", tag, "--repo", REPO, "--dir", str(tmp),
       "--pattern", name, "--pattern", "SHA256SUMS.txt")
    checks = (tmp / "SHA256SUMS.txt").read_text().splitlines()
    require([line.split()[0] for line in checks if line.split()[1:] == [name]]
            == [digest(tmp / name)], "확장 ZIP 체크섬이 일치하지 않습니다.")
    with (tmp / "source.zip").open("xb") as source:
        gh("api", f"repos/{REPO}/zipball/{tag}", output=source)
    staged = tmp / "staged"
    unpack(tmp / name, staged / "extension")
    unpack(tmp / "source.zip", tmp / "tag", source=True)
    require(inventory(staged / "extension") == inventory(tmp / "tag/extension"),
            "릴리스 확장이 태그 소스와 다릅니다.")
    (tmp / "tag/server").rename(staged / "server")
    version = json.loads((staged / "extension/manifest.json").read_text())["version"]
    server = (staged / "server/index.mjs").read_text()
    require(version == tag[1:] and
            re.search(r"serverInfo:\s*\{\s*name:\s*'safari-qa-bridge',\s*version:\s*'"
                      + re.escape(version) + "'", server), "서버 및 확장 버전을 확인할 수 없습니다.")
    receipt = {"repo": REPO, "tag": tag, "files": inventory(staged)}
    (staged / RECEIPT).write_text(json.dumps(receipt, sort_keys=True))
    return staged, receipt


def prepare(root, version=None):
    require(not version or TAG.fullmatch(version), "버전은 v0.7.0 형식으로 지정하세요.")
    require(root.is_absolute() and not root.is_symlink(), "절대 경로의 일반 폴더가 필요합니다.")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    current = root / "current"
    previous = check_current(current)
    info = json.loads(gh("release", "view", *([version] if version else []),
                         "--repo", REPO, "--json", "tagName,isDraft,isPrerelease"))
    tag = info["tagName"]
    require(TAG.fullmatch(tag) and (not version or version == tag) and
            not info["isPrerelease"] and not info["isDraft"], "정식 릴리스가 아닙니다.")
    with tempfile.TemporaryDirectory(prefix=".stage-", dir=root) as temp:
        staged, receipt = stage(Path(temp), tag)
        require(check_current(current) == previous, "준비 중 기존 설치가 변경됐습니다.")
        if previous and previous["tag"] == tag:
            require(previous == receipt, "동일 태그의 파일이 달라 교체하지 않았습니다.")
        else:
            if previous:
                backup = Path(tempfile.mkdtemp(prefix="backup-", dir=root)) / "previous"
                current.rename(backup)
                print("이전 버전 보관", backup)
            try:
                staged.rename(current)
            except OSError:
                if previous and not current.exists():
                    backup.rename(current)
                raise
    print("준비 완료", tag)
    print("확장", current / "extension")
    print("서버", current / "server/index.mjs")
    return current


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version")
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--no-finder", action="store_true")
    args = parser.parse_args()
    try:
        os.umask(0o077)
        folder = prepare(args.root, args.version)
        if not args.no_finder:
            subprocess.run(["open", "-R", str(folder / "extension")], check=True)
    except (OSError, ValueError, BadZipFile, KeyError, subprocess.SubprocessError) as exc:
        raise SystemExit(f"중단: {exc}")
