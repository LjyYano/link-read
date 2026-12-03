"""Offline regression checks for the Windows sidecar, installer, and release feed."""

import json
from pathlib import Path
import re
import struct
import zlib

import pytest


ROOT = Path(__file__).resolve().parents[1]
NATIVE = ROOT / "desktop/src-tauri"
SCRIPTS = ROOT / "desktop/scripts"


@pytest.fixture
def packaging_scripts(monkeypatch):
    monkeypatch.syspath_prepend(str(SCRIPTS))
    import bundle_sidecar
    import collect_licenses
    import release_win

    return bundle_sidecar, collect_licenses, release_win


def test_windows_icon_has_valid_png_entries():
    icon = (NATIVE / "icons/icon.ico").read_bytes()
    reserved, kind, size_count = struct.unpack_from("<HHH", icon)
    assert (reserved, kind, size_count) == (0, 1, 7)
    offsets = 6 + 16 * size_count
    sizes = set()
    for index in range(size_count):
        width, height, colors, reserved, planes, depth, length, offset = struct.unpack_from(
            "<BBBBHHII", icon, 6 + 16 * index,
        )
        assert (colors, reserved, planes, depth) == (0, 0, 1, 32)
        assert offset == offsets and offset + length <= len(icon)
        offsets += length
        png = icon[offset:offset + length]
        assert png[:8] == b"\x89PNG\r\n\x1a\n"
        assert png[12:16] == b"IHDR"
        width, height = width or 256, height or 256
        assert struct.unpack_from(">II", png, 16) == (width, height)
        sizes.add((width, height))
        pos = 8
        compressed = bytearray()
        while pos < len(png):
            chunk_length, chunk_type = struct.unpack_from(">I4s", png, pos)
            end = pos + 8 + chunk_length
            crc, = struct.unpack_from(">I", png, end)
            assert zlib.crc32(png[pos + 4:end]) == crc
            if chunk_type == b"IDAT":
                compressed.extend(png[pos + 8:end])
            pos = end + 4
        assert chunk_type == b"IEND" and pos == len(png)
        assert len(zlib.decompress(compressed)) == height * (1 + 4 * width)
    assert offsets == len(icon)
    assert sizes == {(size, size) for size in (16, 24, 32, 48, 64, 128, 256)}


def test_windows_tauri_bundle_config():
    base = json.loads((NATIVE / "tauri.conf.json").read_text(encoding="utf-8"))
    assert "icons/icon.ico" in base["bundle"]["icon"]
    csp = dict(part.strip().split(" ", 1) for part in base["app"]["security"]["csp"].split(";"))
    for directive in ("frame-src", "img-src"):
        assert "http://linkread-reader.localhost" in csp[directive].split()

    config = json.loads((NATIVE / "tauri.windows-bundle.json").read_text(encoding="utf-8"))
    bundle = config["bundle"]
    assert bundle["active"] is True
    assert bundle["targets"] == ["nsis"]
    assert bundle["windows"]["webviewInstallMode"] == {"type": "downloadBootstrapper"}
    assert bundle["windows"]["nsis"] == {
        "installMode": "currentUser", "languages": ["SimpChinese", "English"], "displayLanguageSelector": True,
    }
    assert bundle["resources"] == {
        "../build/licenses/": "licenses/", "../build/sidecar/dist/linkread-sidecar/": "sidecar/",
    }
    assert config["build"]["beforeBuildCommand"] == "npm run build && node scripts/run_bundle_sidecar.mjs"


@pytest.mark.parametrize(("machine", "target"), [
    ("AMD64", "x86_64-pc-windows-msvc"), ("x86_64", "x86_64-pc-windows-msvc"),
    ("ARM64", "aarch64-pc-windows-msvc"), ("aarch64", "aarch64-pc-windows-msvc"),
])
def test_windows_sidecar_targets_and_paths(packaging_scripts, machine, target):
    sidecar, _, _ = packaging_scripts
    assert sidecar.target_for_machine("win32", machine) == target
    assert sidecar.default_python(ROOT, "win32") == ROOT / ".venv/Scripts/python.exe"
    assert sidecar.sidecar_executable(ROOT, "win32") == ROOT / "linkread-sidecar.exe"
    assert sidecar.default_python(ROOT, "darwin") == ROOT / ".venv/bin/python"
    assert sidecar.sidecar_executable(ROOT, "darwin") == ROOT / "linkread-sidecar"


def test_inventory_lists_windows_native_libraries(packaging_scripts, tmp_path):
    _, licenses, _ = packaging_scripts
    runtime = tmp_path / "_internal"
    runtime.mkdir()
    for name in ("python312.DLL", "_ssl.pyd", "libcrypto.dylib", "plugin.so", "runtime.txt"):
        (runtime / name).touch()
    assert licenses.bundled_native_libraries(tmp_path) == [
        "_internal/_ssl.pyd", "_internal/libcrypto.dylib", "_internal/plugin.so", "_internal/python312.DLL",
    ]


def test_windows_updater_manifest_merges_equal_versions(packaging_scripts):
    _, _, release = packaging_scripts
    base = "https://example.test/releases/v1.3.0"
    mac = {"version": "1.3.0", "notes": "版本说明", "pub_date": "2026-12-03T00:00:00Z",
           "platforms": {"darwin-aarch64": {"url": f"{base}/example.app.tar.gz", "signature": "mac-signature"}}}
    windows = release.manifest("1.3.0", "x64", base + "/", "LinkRead-windows-x64-setup.exe", "x64-signature\n")
    arm = release.manifest("1.3.0", "arm64", base, "LinkRead-windows-arm64-setup.exe", "arm-signature", notes=" 新说明 ")
    merged = release.merge_manifests(release.merge_manifests(mac, windows), arm)
    assert merged == {"version": "1.3.0", "notes": "新说明", "pub_date": mac["pub_date"], "platforms": {
        **mac["platforms"],
        "windows-x86_64": {"url": f"{base}/LinkRead-windows-x64-setup.exe", "signature": "x64-signature"},
        "windows-aarch64": {"url": f"{base}/LinkRead-windows-arm64-setup.exe", "signature": "arm-signature"},
    }}
    assert list(mac["platforms"]) == ["darwin-aarch64"]
    assert release.target_for_arch("x64") == "x86_64-pc-windows-msvc"
    assert release.target_for_arch("arm64") == "aarch64-pc-windows-msvc"
    with pytest.raises(ValueError, match="同一个发布版本"):
        release.merge_manifests({**mac, "version": "1.2.0"}, windows)


def test_windows_release_redacts_inline_key_and_password(packaging_scripts):
    _, _, release = packaging_scripts
    secrets = {"TAURI_SIGNING_PRIVATE_KEY": "test key\nencoded-key-data", "LINKREAD_WIN_SIGN_PASSWORD": "test-pw"}
    assert release.sanitize_error_text("sign failed: encoded-key-data / test-pw", secrets) == (
        "sign failed: <REDACTED:TAURI_SIGNING_PRIVATE_KEY> / <REDACTED:LINKREAD_WIN_SIGN_PASSWORD>"
    )


def test_github_workflow_has_only_manual_trigger():
    workflow = (ROOT / ".github/workflows/build-windows.yml").read_text(encoding="utf-8")
    trigger_block = re.search(r"^on:[ \t]*\n((?:^ +.*\n)+)", workflow, re.MULTILINE)
    assert trigger_block is not None
    assert re.findall(r"^ {2}(\w+):", trigger_block[1], re.MULTILINE) == ["workflow_dispatch"]
    assert not re.search(r"^ *\b(push|pull_request(?:_target)?|schedule):", workflow, re.MULTILINE)
