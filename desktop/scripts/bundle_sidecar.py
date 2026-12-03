"""Freeze the local Python sidecar and collect licenses for the Tauri bundle."""

import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys


MACHO_MAGICS = {
    b"\xfe\xed\xfa\xce",
    b"\xce\xfa\xed\xfe",
    b"\xfe\xed\xfa\xcf",
    b"\xcf\xfa\xed\xfe",
    b"\xca\xfe\xba\xbe",
    b"\xbe\xba\xfe\xca",
}
NESTED_BUNDLE_SUFFIXES = {".framework", ".bundle", ".app"}
TARGETS = {
    "darwin": {"arm64": "aarch64-apple-darwin", "x86_64": "x86_64-apple-darwin"},
    "win32": {
        "amd64": "x86_64-pc-windows-msvc", "x86_64": "x86_64-pc-windows-msvc",
        "arm64": "aarch64-pc-windows-msvc", "aarch64": "aarch64-pc-windows-msvc",
    },
}


def target_for_machine(platform_name: str, machine: str) -> str:
    try:
        return TARGETS[platform_name][machine.lower()]
    except KeyError:
        raise ValueError(f"不支持的 sidecar 构建平台或架构：{platform_name} / {machine}") from None


def default_python(root: Path, platform_name: str) -> Path:
    return root / (".venv/Scripts/python.exe" if platform_name == "win32" else ".venv/bin/python")


def sidecar_executable(sidecar_dir: Path, platform_name: str) -> Path:
    return sidecar_dir / ("linkread-sidecar.exe" if platform_name == "win32" else "linkread-sidecar")


def is_macho_file(path: Path) -> bool:
    if path.is_symlink() or not path.is_file():
        return False
    try:
        with path.open("rb") as handle:
            return handle.read(4) in MACHO_MAGICS
    except OSError:
        return False


def nested_bundle_dirs(root: Path) -> list[Path]:
    return sorted(
        (
            path for path in root.rglob("*")
            if not path.is_symlink() and path.is_dir() and path.suffix.lower() in NESTED_BUNDLE_SUFFIXES
        ),
        key=lambda path: (-len(path.parts), path.as_posix()),
    )


def _bundle_main_executables(bundle: Path) -> set[Path]:
    executables: set[Path] = set()
    candidates = [
        (bundle / "Contents" / "Info.plist", bundle / "Contents" / "MacOS"),
        (bundle / "Resources" / "Info.plist", bundle),
    ]
    versions_dir = bundle / "Versions"
    if versions_dir.is_dir() and not versions_dir.is_symlink():
        for version_dir in versions_dir.iterdir():
            if version_dir.is_dir() and not version_dir.is_symlink():
                candidates.append((version_dir / "Resources" / "Info.plist", version_dir))
    for plist_path, exe_root in candidates:
        if plist_path.is_symlink() or not plist_path.is_file():
            continue
        try:
            info = plistlib.loads(plist_path.read_bytes())
        except Exception:
            continue
        executable_name = info.get("CFBundleExecutable")
        if isinstance(executable_name, str) and executable_name.strip():
            exe_path = exe_root / executable_name
            if not exe_path.is_symlink() and exe_path.is_file():
                executables.add(exe_path)
    return executables


def collect_sign_targets(sidecar_dir: Path) -> list[Path]:
    """Return bottom-up codesign targets: standalone Mach-Os, nested bundles, then entrypoint."""
    entrypoint = sidecar_dir / "linkread-sidecar"
    bundles = nested_bundle_dirs(sidecar_dir)
    bundle_executables: set[Path] = set()
    for bundle in bundles:
        bundle_executables.update(_bundle_main_executables(bundle))

    macho_bins = sorted(
        (
            path for path in sidecar_dir.rglob("*")
            if path != entrypoint and path not in bundle_executables and is_macho_file(path)
        ),
        key=lambda path: (-len(path.parts), path.as_posix()),
    )
    targets = [*macho_bins, *bundles]
    if entrypoint.is_file() and not entrypoint.is_symlink():
        targets.append(entrypoint)
    return targets


def main() -> None:
    desktop = Path(__file__).resolve().parents[1]
    root = desktop.parent
    python = Path(os.environ.get("LINKREAD_PYTHON") or default_python(root, sys.platform)).expanduser()
    if sys.platform not in TARGETS or not python.is_file():
        raise SystemExit("请在 macOS 或 Windows 上准备本仓库的 .venv，安装桌面后端、yt-dlp 和 PyInstaller，或配置 LINKREAD_PYTHON。")

    # sysconfig identifies the interpreter architecture even when Windows emulates x64 Python on ARM64.
    probe = "import platform; print(platform.machine())"
    if sys.platform == "win32":
        probe = "import sysconfig; print(sysconfig.get_platform().split('-')[-1])"
    architecture = subprocess.check_output([python, "-c", probe], encoding="utf-8", timeout=30).strip()
    try:
        target = target_for_machine(sys.platform, architecture)
    except ValueError as error:
        raise SystemExit(str(error)) from None
    if os.environ.get("TAURI_ENV_TARGET_TRIPLE", target) != target:
        raise SystemExit("请使用目标架构对应的 Python 与 Rust 工具链构建 LinkRead。")

    build = desktop / "build" / "sidecar"
    dist_root = build / "dist"
    sidecar_dir = dist_root / "linkread-sidecar"
    binaries = desktop / "src-tauri" / "binaries"
    licenses = desktop / "build" / "licenses"

    if dist_root.exists():
        shutil.rmtree(dist_root)
    if binaries.is_dir():
        for legacy in binaries.glob("linkread-sidecar-*"):
            if legacy.is_symlink() or legacy.is_file():
                legacy.unlink()
            elif legacy.is_dir():
                shutil.rmtree(legacy)

    environment = dict(os.environ, PYINSTALLER_CONFIG_DIR=str(build / "cache"))
    subprocess.run([python, "-c", "import yt_dlp"], check=True, timeout=30)

    identity = os.environ.get("LINKREAD_SIDECAR_SIGNING_IDENTITY") if sys.platform == "darwin" else None
    platform_flags = ["--noconsole"] if sys.platform == "win32" else [
        "--target-arch", architecture,
        *(["--codesign-identity", identity] if identity else []),
    ]
    subprocess.run([
        python, "-m", "PyInstaller", "--noconfirm", "--onedir", "--bootloader-ignore-signals",
        *platform_flags, "--name", "linkread-sidecar", "--paths", root / "src",
        "--collect-data", "linkread_desktop.renderers",
        "--collect-data", "linkread_desktop.ai",
        "--distpath", dist_root, "--workpath", build / "work",
        "--specpath", build, desktop / "scripts/sidecar.py",
    ], cwd=root, env=environment, check=True, timeout=600)

    executable = sidecar_executable(sidecar_dir, sys.platform)
    if not executable.is_file():
        raise SystemExit(f"未生成 sidecar 可执行文件：{executable}")

    if identity and identity.startswith("Developer ID Application:"):
        for target_path in collect_sign_targets(sidecar_dir):
            subprocess.run([
                "codesign", "--force", "--timestamp", "--options", "runtime", "--sign", identity, str(target_path),
            ], check=True, timeout=120)

    # Audit runtime distributions actually frozen inside the --onedir sidecar alongside Python/npm/Rust notices.
    subprocess.run([
        python, desktop / "scripts/collect_licenses.py",
        "--target", target,
        "--output", licenses,
        "--sidecar-dir", sidecar_dir,
    ], cwd=root, check=True, timeout=360)


if __name__ == "__main__":
    main()
