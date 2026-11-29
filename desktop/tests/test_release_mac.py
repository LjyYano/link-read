"""Offline regression checks for the macOS release script."""

from base64 import b64encode
import os
from pathlib import Path
import plistlib
import runpy

import pytest


release = runpy.run_path(str(Path(__file__).parents[1] / "scripts/release_mac.py"))
bundle_sidecar = runpy.run_path(str(Path(__file__).parents[1] / "scripts/bundle_sidecar.py"))


def test_keychain_profile_can_notarize_without_plaintext_credentials(monkeypatch):
    for name in (*release["NOTARY_API"], *release["NOTARY_ACCOUNT"]):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("LINKREAD_NOTARY_PROFILE", "LinkRead")

    assert release["notary_options"]() == ["--keychain-profile", "LinkRead"]


def test_update_feed_rejects_a_signature_bound_to_a_different_version(tmp_path):
    archive = tmp_path / "LinkRead-macos-arm64.app.tar.gz"
    key_id = b"key-1234"
    public_data = b"Ed" + key_id + bytes(32)
    signed_data = b"ED" + key_id + bytes(64)
    signature = b64encode(b"untrusted comment: test\n" + b64encode(signed_data)
                          + b"\ntrusted comment: timestamp:0\tversion:0.1.0\n").decode("ascii")
    archive.with_suffix(".gz.sig").write_text(signature)
    assets = "https://example.test/releases/v0.1.0"

    metadata = release["manifest"]("0.1.0", "aarch64", assets, archive, public_data)
    assert metadata["platforms"]["darwin-aarch64"] == {
        "url": f"{assets}/LinkRead-macos-arm64.app.tar.gz", "signature": signature,
    }
    assert "notes" not in metadata

    noted = release["manifest"](
        "0.1.0", "aarch64", assets, archive, public_data,
        notes="  - Added menu bar icon\n  - Added background auto-download  ",
        pub_date="2026-11-29T06:00:00Z",
    )
    assert noted["notes"] == "- Added menu bar icon\n  - Added background auto-download"
    assert noted["pub_date"] == "2026-11-29T06:00:00Z"
    with pytest.raises(ValueError, match="版本与发布版本不匹配"):
        release["manifest"]("0.2.0", "aarch64", assets, archive, public_data)


def test_account_notarization_uses_env_password_flag_and_sanitizes_secrets(monkeypatch):
    for name in release["NOTARY_API"]:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("LINKREAD_NOTARY_PROFILE", raising=False)
    monkeypatch.setenv("APPLE_ID", "dev@example.test")
    monkeypatch.setenv("APPLE_TEAM_ID", "TEAM123456")
    monkeypatch.setenv("APPLE_PASSWORD", "super-secret-app-pw")

    args = release["notary_options"]()
    assert args == ["--apple-id", "dev@example.test", "--team-id", "TEAM123456", "--password", "@env:APPLE_PASSWORD"]
    assert "super-secret-app-pw" not in " ".join(args)
    sanitized = release["sanitize_error_text"]("failed with super-secret-app-pw on stderr")
    assert "super-secret-app-pw" not in sanitized
    assert "<REDACTED:APPLE_PASSWORD>" in sanitized


def _write_macho(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"\xcf\xfa\xed\xfe" + b"\x00" * 16)


def test_sidecar_sign_targets_include_framework_bundles_and_skip_symlinks(tmp_path):
    sidecar = tmp_path / "linkread-sidecar"
    entrypoint = sidecar / "linkread-sidecar"
    _write_macho(entrypoint)
    dylib = sidecar / "_internal" / "libcrypto.3.dylib"
    _write_macho(dylib)
    ext = sidecar / "_internal" / "pkg" / "helper.so"
    _write_macho(ext)
    (sidecar / "_internal" / "readme.txt").write_text("not macho", encoding="utf-8")

    fw = sidecar / "_internal" / "Python.framework"
    ver = fw / "Versions" / "3.11"
    fw_bin = ver / "Python"
    _write_macho(fw_bin)
    plist_path = ver / "Resources" / "Info.plist"
    plist_path.parent.mkdir(parents=True, exist_ok=True)
    plist_path.write_bytes(plistlib.dumps({"CFBundleExecutable": "Python", "CFBundleIdentifier": "org.python.python"}))
    os.symlink("3.11", fw / "Versions" / "Current")
    os.symlink("Versions/Current/Python", fw / "Python")
    os.symlink("Versions/Current/Resources", fw / "Resources")
    os.symlink("Python.framework/Versions/3.11/Python", sidecar / "_internal" / "Python")

    targets = bundle_sidecar["collect_sign_targets"](sidecar)
    assert targets == [ext, dylib, fw, entrypoint]
    assert fw_bin not in targets
    assert (sidecar / "_internal" / "Python") not in targets


def test_sync_sidecar_bundle_preserves_framework_symlinks_and_detects_machos(tmp_path):
    sidecar = tmp_path / "sidecar-src"
    _write_macho(sidecar / "linkread-sidecar")
    fw = sidecar / "_internal" / "Python.framework"
    _write_macho(fw / "Versions" / "3.11" / "Python")
    (fw / "Versions" / "3.11" / "Resources").mkdir(parents=True, exist_ok=True)
    (fw / "Versions" / "3.11" / "Resources" / "Info.plist").write_text("<plist/>", encoding="utf-8")
    os.symlink("3.11", fw / "Versions" / "Current")
    os.symlink("Versions/Current/Python", fw / "Python")
    os.symlink("Versions/Current/Resources", fw / "Resources")
    os.symlink("Python.framework/Versions/3.11/Python", sidecar / "_internal" / "Python")

    app = tmp_path / "LinkRead.app"
    _write_macho(app / "Contents" / "MacOS" / "linkread-desktop")
    stale = app / "Contents" / "Resources" / "sidecar" / "stale.txt"
    stale.parent.mkdir(parents=True, exist_ok=True)
    stale.write_text("stale", encoding="utf-8")

    release["sync_sidecar_bundle"](app, sidecar)

    synced = app / "Contents" / "Resources" / "sidecar"
    assert not (synced / "stale.txt").exists()
    assert (synced / "_internal" / "Python").is_symlink()
    assert os.readlink(synced / "_internal" / "Python") == "Python.framework/Versions/3.11/Python"
    assert (synced / "_internal" / "Python.framework" / "Python").is_symlink()
    assert (synced / "_internal" / "Python.framework" / "Resources").is_symlink()
    assert (synced / "_internal" / "Python.framework" / "Versions" / "Current").is_symlink()

    bundles, machos = release["find_nested_bundles_and_machos"](app)
    assert bundles == [synced / "_internal" / "Python.framework"]
    assert machos == [
        app / "Contents" / "MacOS" / "linkread-desktop",
        synced / "_internal" / "Python.framework" / "Versions" / "3.11" / "Python",
        synced / "linkread-sidecar",
    ]
