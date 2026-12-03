"""Build and verify a Windows NSIS installer and optional Tauri updater assets."""

import argparse
from base64 import b64decode
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import shutil
import struct
import subprocess
import sys
import tempfile
from urllib.parse import quote

from bundle_sidecar import default_python, target_for_machine
from release_mac import DEFAULT_FEED, RELEASES_URL, https_url, minisign_data


DESKTOP = Path(__file__).resolve().parents[1]
ARCHITECTURES = {"x64": "x86_64", "arm64": "aarch64"}
PE_MACHINES = {"x64": 0x8664, "arm64": 0xAA64}
SIGNING_ENV = (
    "TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PATH", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
    "LINKREAD_WIN_SIGN_COMMAND", "LINKREAD_WIN_SIGN_PASSWORD",
)


def target_for_arch(arch: str) -> str:
    if arch not in ARCHITECTURES:
        raise ValueError(f"不支持的 Windows 架构：{arch}")
    return target_for_machine("win32", ARCHITECTURES[arch])


def sanitize_error_text(message, environment=None) -> str:
    environment = os.environ if environment is None else environment
    values = {}
    for name, value in environment.items():
        if value and (name in SIGNING_ENV or name.endswith(("_PASSWORD", "_TOKEN", "_SECRET", "_API_KEY", "_PRIVATE_KEY"))):
            values[value] = name
            values.update((line, name) for line in value.splitlines() if len(line) >= 4)
    cleaned = str(message)
    for value in sorted(values, key=len, reverse=True):
        cleaned = cleaned.replace(value, f"<REDACTED:{values[value]}>")
    return cleaned


def manifest(version, arch, assets_base, installer, signature, notes=None, pub_date=None) -> dict:
    target_for_arch(arch)
    payload = {"version": version, "platforms": {f"windows-{ARCHITECTURES[arch]}": {
        "url": f"{assets_base.rstrip('/')}/{quote(Path(installer).name)}",
        "signature": signature.strip(),
    }}}
    if notes and notes.strip():
        payload["notes"] = notes.strip()
    if pub_date:
        payload["pub_date"] = pub_date
    return payload


def merge_manifests(existing: dict, update: dict) -> dict:
    if not isinstance(existing, dict) or not update.get("version") or existing.get("version") != update["version"]:
        raise ValueError("现有 latest.json 与当前构建必须使用同一个发布版本。")
    if not isinstance(existing.get("platforms"), dict) or not isinstance(update.get("platforms"), dict):
        raise ValueError("latest.json 的 platforms 必须是 JSON 对象。")
    merged = {**update, **existing, "platforms": {**existing["platforms"], **update["platforms"]}}
    if "notes" in update:
        merged["notes"] = update["notes"]
    return merged


def run_step(label, command, *, env, timeout, cwd=DESKTOP, quiet=False) -> str:
    try:
        result = subprocess.run(
            command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True,
            encoding="utf-8", errors="replace", timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise ValueError(f"{label}超时（{timeout} 秒）。") from None
    except OSError as error:
        raise ValueError(f"无法启动{label}：{error.strerror}") from None
    if result.returncode or not quiet:
        for output in (result.stdout, result.stderr):
            if output.strip():
                print(sanitize_error_text(output.rstrip()), flush=True)
    if result.returncode:
        raise ValueError(f"{label}失败（退出码 {result.returncode}）。")
    return result.stdout


def preflight_checks(python: Path, arch: str, env: dict) -> Path:
    missing = [name for name in ("cargo", "npm", "node") if not shutil.which(name)]
    if missing:
        raise ValueError(f"缺少打包工具：{', '.join(missing)}。")
    if not python.is_file():
        raise ValueError(f"找不到打包 Python：{python}")
    probe = "import PyInstaller, yt_dlp, sysconfig; print(sysconfig.get_platform().split('-')[-1])"
    machine = run_step("检查 Python、PyInstaller 和 yt-dlp", [python, "-c", probe], env=env, timeout=30, quiet=True)
    if target_for_machine("win32", machine.strip()) != target_for_arch(arch):
        raise ValueError(f"{arch} 打包需要相同架构的 Windows Python 与 PyInstaller。")
    tauri = DESKTOP / "node_modules/@tauri-apps/cli/tauri.js"
    if not tauri.is_file():
        raise ValueError("缺少 Tauri CLI，请运行 npm ci --prefix desktop。")
    return tauri


def find_7zip() -> Path:
    for name in ("7z.exe", "7zz.exe"):
        if executable := shutil.which(name):
            return Path(executable)
        for variable in ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"):
            if directory := os.environ.get(variable):
                candidate = Path(directory) / "7-Zip" / name
                if candidate.is_file():
                    return candidate
    raise ValueError("验证 NSIS 安装包需要 7-Zip，请安装带 NSIS 解包支持的 7z.exe。")


def verify_machine(executable: Path, arch: str) -> None:
    with executable.open("rb") as data:
        if data.read(2) == b"MZ":
            data.seek(0x3C)
            offset = data.read(4)
            if len(offset) == 4:
                data.seek(int.from_bytes(offset, "little"))
                if data.read(6) == b"PE\0\0" + struct.pack("<H", PE_MACHINES[arch]):
                    return
    raise ValueError(f"{executable.name} 不是预期的 {arch} Windows 可执行文件。")


def verify_installer(seven_zip, installer, staging, arch, binary, env) -> None:
    extracted = staging / "installed-files"
    run_step("解包并检查 NSIS 安装包", [seven_zip, "x", "-y", "-sccUTF-8", f"-o{extracted}", installer],
             env=env, timeout=120, quiet=True)
    sidecars = list(extracted.rglob("sidecar/linkread-sidecar.exe"))
    if len(sidecars) != 1:
        raise ValueError("NSIS 安装包缺少唯一的 sidecar/linkread-sidecar.exe。")
    sidecar = sidecars[0]
    root = sidecar.parent.parent
    license_manifest = root / "licenses/manifest.json"
    if not license_manifest.is_file():
        raise ValueError("NSIS 安装包缺少 licenses/manifest.json。")
    if json.loads(license_manifest.read_text(encoding="utf-8")).get("target") != target_for_arch(arch):
        raise ValueError("安装包许可清单的目标架构与发布架构不一致。")
    verify_machine(root / f"{binary}.exe", arch)
    verify_machine(sidecar, arch)
    # Verify the windowless sidecar still writes JSON to a redirected stdout pipe.
    library = staging / "smoke-library"
    output = run_step("检查解包后的 sidecar", [sidecar, "--library", library, "library"],
                      env=env, timeout=60, quiet=True)
    if not output.strip() or json.loads(output).get("type") != "library":
        raise ValueError("NSIS 安装包中的 sidecar 未返回有效的资料库响应。")


def sign_authenticode(installer: Path, use_signtool: bool, env: dict) -> None:
    custom = os.environ.get("LINKREAD_WIN_SIGN_COMMAND")
    if custom:
        # This is a trusted, native Windows command line. Append the output path as one argument.
        run_step("Authenticode 签名", f'{custom} "{installer}"', env=env, timeout=300)
    elif use_signtool:
        signtool = shutil.which("signtool")
        if signtool is None:
            raise ValueError("未找到 signtool，请从 Windows SDK 开发者终端执行 --authenticode。")
        run_step("Authenticode 签名", [signtool, "sign", "/a", "/fd", "SHA256", "/td", "SHA256",
                                       "/tr", "https://timestamp.digicert.com", installer], env=env, timeout=300)
        run_step("Authenticode 验签", [signtool, "verify", "/pa", installer], env=env, timeout=60)


def sign_update(tauri, installer, version, public_data, env) -> tuple[Path, str]:
    signing = dict(env, TAURI_SIGNING_PRIVATE_KEY=os.environ["TAURI_SIGNING_PRIVATE_KEY"])
    if "TAURI_SIGNING_PRIVATE_KEY_PASSWORD" in os.environ:
        signing["TAURI_SIGNING_PRIVATE_KEY_PASSWORD"] = os.environ["TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]
    try:
        key_path = Path(signing["TAURI_SIGNING_PRIVATE_KEY"]).expanduser()
        if key_path.is_file():
            signing["TAURI_SIGNING_PRIVATE_KEY_PATH"] = str(key_path.resolve())
            signing.pop("TAURI_SIGNING_PRIVATE_KEY")
    except (OSError, ValueError):
        pass  # Inline signing keys are not necessarily valid Windows paths.
    run_step("Tauri 更新签名", ["node", tauri, "signer", "sign", "--app-version", version, installer],
             env=signing, timeout=120, quiet=True)
    path = installer.with_suffix(".exe.sig")
    signature = path.read_text(encoding="utf-8").strip()
    signed_data = minisign_data(signature)
    if len(signed_data) != 74 or public_data[2:10] != signed_data[2:10]:
        raise ValueError("更新签名私钥与内置的更新公钥不匹配。")
    comment = b64decode(signature, validate=True).splitlines()[2:3]
    if not comment or f"version:{version}".encode("utf-8") not in comment[0].split(b"\t"):
        raise ValueError("更新签名与发布版本不匹配。")
    return path, signature


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--arch", choices=ARCHITECTURES, help="目标架构，默认使用当前 Windows 架构")
    parser.add_argument("--feed", default=DEFAULT_FEED, type=https_url, help="更新清单 HTTPS 地址")
    parser.add_argument("--assets-base", type=https_url, help="本版本附件的 HTTPS 目录，默认使用 GitHub Release")
    parser.add_argument("--public-key", type=Path, help="内置的 Tauri .pub 文件，签名发行时必填")
    parser.add_argument("--sign-updater", action="store_true", help="为安装包签名并生成 latest.json")
    parser.add_argument("--merge-manifest", type=Path, help="合并同版本的 latest.json")
    parser.add_argument("--authenticode", action="store_true", help="用 Windows SDK 的 signtool 签署安装包")
    notes_group = parser.add_mutually_exclusive_group()
    notes_group.add_argument("--notes", help="版本更新说明")
    notes_group.add_argument("--notes-file", type=Path, help="UTF-8 版本更新说明文件")
    options = parser.parse_args()

    if sys.platform != "win32":
        raise ValueError("请在 Windows 上构建并验证 NSIS 安装包。")
    if options.sign_updater and (not options.public_key or not os.environ.get("TAURI_SIGNING_PRIVATE_KEY")):
        raise ValueError("启用 --sign-updater 时需要 --public-key 和 TAURI_SIGNING_PRIVATE_KEY。")
    if options.merge_manifest and not options.sign_updater:
        raise ValueError("请使用 --sign-updater 生成要合并的平台条目。")
    arch = options.arch
    if arch is None:
        host_arch = target_for_machine("win32", platform.machine()).split("-")[0]
        arch = next(name for name, value in ARCHITECTURES.items() if value == host_arch)
    target = target_for_arch(arch)
    native = DESKTOP / "src-tauri"
    base = json.loads((native / "tauri.conf.json").read_text(encoding="utf-8"))
    config = json.loads((native / "tauri.windows-bundle.json").read_text(encoding="utf-8"))
    product, version = base["productName"], base["version"]
    notes = options.notes_file.expanduser().read_text(encoding="utf-8") if options.notes_file else options.notes
    existing = None
    if options.merge_manifest:
        existing = json.loads(options.merge_manifest.expanduser().read_text(encoding="utf-8"))
        merge_manifests(existing, {"version": version, "platforms": {}})
    public_data = b""
    if options.public_key:
        public_key = options.public_key.expanduser().read_text(encoding="utf-8").strip()
        public_data = minisign_data(public_key)
        if len(public_data) != 42 or public_data[:2] != b"Ed":
            raise ValueError("--public-key 必须指向 Tauri 生成的 .pub 公钥文件。")
        config["plugins"] = {"updater": {"pubkey": public_key, "endpoints": [options.feed], "requireSignedVersion": True}}

    python = Path(os.environ.get("LINKREAD_PYTHON") or default_python(DESKTOP.parent, sys.platform)).expanduser().absolute()
    env = {name: value for name, value in os.environ.items()
           if name not in (*SIGNING_ENV, "LINKREAD_WATCH_PARENT")}
    env.update(LINKREAD_PYTHON=str(python), PYTHONUTF8="1")
    tauri = preflight_checks(python, arch, env)
    seven_zip = find_7zip()
    metadata = run_step("读取 Cargo 构建目录", ["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"],
                        env=env, cwd=native, timeout=120, quiet=True)
    cargo = json.loads(metadata)
    target_dir = Path(cargo["target_directory"])
    package = next(package for package in cargo["packages"] if Path(package["manifest_path"]).parent == native)
    binary = base.get("mainBinaryName") or package["name"]
    raw_installer = target_dir / target / "release/bundle/nsis" / f"{product}_{version}_{arch}-setup.exe"
    raw_installer.unlink(missing_ok=True)
    output = DESKTOP / "build/release/windows" / arch / ("signed" if options.sign_updater else "unsigned")
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="build-", dir=output) as temporary:
        staging = Path(temporary)
        override = staging / "tauri.release.json"
        override.write_text(json.dumps(config, ensure_ascii=False), encoding="utf-8")
        print(f"构建 {arch} NSIS 安装包…", flush=True)
        run_step("Tauri NSIS 构建", ["node", tauri, "build", "--config", override, "--target", target, "--bundles", "nsis"],
                 env=env, timeout=3600)
        installer = staging / f"{product}-windows-{arch}-setup.exe"
        shutil.copy2(raw_installer, installer)
        verify_installer(seven_zip, installer, staging, arch, binary, env)
        sign_env = dict(env)
        if "LINKREAD_WIN_SIGN_PASSWORD" in os.environ:
            sign_env["LINKREAD_WIN_SIGN_PASSWORD"] = os.environ["LINKREAD_WIN_SIGN_PASSWORD"]
        sign_authenticode(installer, options.authenticode, sign_env)
        artifacts = [installer]
        if options.sign_updater:
            signature_path, signature = sign_update(tauri, installer, version, public_data, env)
            assets_base = options.assets_base or f"{RELEASES_URL}/download/v{quote(version, safe='')}"
            pub_date = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            payload = manifest(version, arch, assets_base, installer, signature, notes, pub_date)
            if existing is not None:
                payload = merge_manifests(existing, payload)
            latest = staging / "latest.json"
            latest.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            artifacts.extend([signature_path, latest])
        for artifact in artifacts:
            artifact.replace(output / artifact.name)
    print(*(output / path.name for path in artifacts), sep="\n")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        raise SystemExit(sanitize_error_text(error)) from None
