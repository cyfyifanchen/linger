import hashlib
import os
from pathlib import Path
import struct
import tempfile
import unittest
from unittest import mock

from mac import package as mac_package


def _thin_macho(cpu_type: int) -> bytes:
    # 64-bit little-endian Mach-O header: magic (0xfeedfacf -> \xcf\xfa\xed\xfe), cputype, cpusubtype, filetype, ncmds, sizeofcmds, flags, reserved
    return b"\xcf\xfa\xed\xfe" + struct.pack("<IIIIIII", cpu_type, 0, 2, 0, 0, 0, 0)


def _fat_macho(*cpu_types: int) -> bytes:
    out = bytearray(b"\xca\xfe\xba\xbe" + struct.pack(">I", len(cpu_types)))
    offset = 4096
    for cpu in cpu_types:
        out += struct.pack(">IIIII", cpu, 0, offset, 64, 12)
        offset += 4096
    return bytes(out)


def _skydive_macho(cpu, symbol_type=0x0F):
    # Minimal LC_SYMTAB fixture. An undefined import has the same name as a definition.
    strings = b"\0"
    symbols = b""
    for name in ("create", "destroy", "render", "capture", "stats"):
        symbols += struct.pack("<IBBHQ", len(strings), symbol_type, 1, 0, 0x100000100)
        strings += b"_skydive_aec3_" + name.encode() + b"\0"
    header = struct.pack("<8I", 0xfeedfacf, cpu, 0, 2, 1, 24, 0, 0)
    return header + struct.pack("<6I", 2, 24, 56, 5, 56 + len(symbols), len(strings)) + symbols + strings


class SkydiveAec3Test(unittest.TestCase):
    def test_prebuilt_and_local_bundle_preserve_the_same_notices(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            notices = root / "SkydiveAEC3-NOTICES.txt"
            notices.write_bytes(b"synthetic notices\n")
            with mock.patch.object(mac_package, "SKYDIVE_NOTICES_SHA256", hashlib.sha256(notices.read_bytes()).hexdigest()):
                for arch, cpu in (("arm64", 0x0100000C), ("x64", 0x01000007)):
                    helper = root / ("linger-skydive" if arch == "arm64" else "linger-skydive-x64")
                    helper.write_bytes(_skydive_macho(cpu))
                    mac_package.check_skydive_helper(arch, path=str(helper))
                    first = Path(mac_package.stage_skydive_bundle(root / arch, helper, "1.0.0"))
                    local = first / "Contents/MacOS/linger-skydive"
                    mac_package.check_skydive_helper(arch, path=str(local))
                    second = Path(mac_package.stage_skydive_bundle(root / "rebuilt" / arch, local, "1.0.0"))
                    copied = second / "Contents/Resources" / notices.name
                    self.assertEqual(copied.read_bytes(), notices.read_bytes())
                    self.assertEqual(copied.stat().st_mode & 0o777, 0o644)

    def test_fails_closed_on_missing_or_mismatched_notices_and_wrong_implementation(self):
        with tempfile.TemporaryDirectory() as raw:
            helper = Path(raw) / "linger-skydive"
            notices = helper.with_name("SkydiveAEC3-NOTICES.txt")
            arm = _skydive_macho(0x0100000C)
            helper.write_bytes(arm)
            for contents in (None, b"", b"partial"):
                if contents is not None:
                    notices.write_bytes(contents)
                with self.assertRaisesRegex(SystemExit, "NOTICES"):
                    mac_package.check_skydive_helper("arm64", path=str(helper))
            with mock.patch.object(mac_package, "SKYDIVE_NOTICES_SHA256", hashlib.sha256(notices.read_bytes()).hexdigest()):
                for bad in (_thin_macho(0x0100000C), _skydive_macho(0x01000007),
                            _skydive_macho(0x0100000C, symbol_type=1), arm[:-1],
                            arm.replace(b"skydive_aec3_capture", b"skydive_aec3_missing")):
                    helper.write_bytes(bad)
                    with self.assertRaises(SystemExit):
                        mac_package.check_skydive_helper("arm64", path=str(helper))

    def test_universal_requires_the_linked_symbols_in_the_requested_slice(self):
        with tempfile.TemporaryDirectory() as raw:
            helper = Path(raw) / "linger-skydive"
            arm = _skydive_macho(0x0100000C)
            intel = _thin_macho(0x01000007)
            fat = struct.pack(">12I", 0xcafebabe, 2, 0x0100000C, 0, 4096, len(arm), 12,
                              0x01000007, 0, 8192, len(intel), 12)
            helper.write_bytes((fat.ljust(4096, b"\0") + arm).ljust(8192, b"\0") + intel)
            notices = helper.with_name("SkydiveAEC3-NOTICES.txt")
            notices.write_bytes(b"synthetic notices\n")
            with mock.patch.object(mac_package, "SKYDIVE_NOTICES_SHA256", hashlib.sha256(notices.read_bytes()).hexdigest()):
                mac_package.check_skydive_helper("arm64", path=str(helper))
                with self.assertRaisesRegex(SystemExit, "AEC3"):
                    mac_package.check_skydive_helper("x64", path=str(helper))


class MacPackageC1ATest(unittest.TestCase):
    def test_privacy_usage_covers_screen_capture_and_tcc_matrix(self):
        for required_key in (
            "NSScreenCaptureUsageDescription",
            "NSMicrophoneUsageDescription",
            "NSSpeechRecognitionUsageDescription",
            "NSAppleEventsUsageDescription",
        ):
            self.assertIn(required_key, mac_package.PRIVACY_USAGE)
            self.assertTrue(mac_package.PRIVACY_USAGE[required_key].strip())

    def test_macho_contains_arch_verifies_thin_and_universal_binaries(self):
        with tempfile.TemporaryDirectory() as tmp:
            arm_bin = os.path.join(tmp, "helper-arm64")
            x64_bin = os.path.join(tmp, "helper-x64")
            fat_bin = os.path.join(tmp, "helper-universal")
            txt_file = os.path.join(tmp, "not-macho")

            with open(arm_bin, "wb") as f:
                f.write(_thin_macho(0x0100000C))
            with open(x64_bin, "wb") as f:
                f.write(_thin_macho(0x01000007))
            with open(fat_bin, "wb") as f:
                f.write(_fat_macho(0x0100000C, 0x01000007))
            with open(txt_file, "wb") as f:
                f.write(b"#!/bin/sh\necho hi\n")

            self.assertTrue(mac_package.macho_contains_arch(arm_bin, "arm64"))
            self.assertFalse(mac_package.macho_contains_arch(arm_bin, "x64"))
            self.assertTrue(mac_package.macho_contains_arch(x64_bin, "x64"))
            self.assertFalse(mac_package.macho_contains_arch(x64_bin, "arm64"))
            self.assertTrue(mac_package.macho_contains_arch(fat_bin, "arm64"))
            self.assertTrue(mac_package.macho_contains_arch(fat_bin, "x64"))
            self.assertFalse(mac_package.macho_contains_arch(txt_file, "arm64"))

    def test_inside_out_nested_signing_orders_helpers_before_outer_app_and_excludes_resigning(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = os.path.join(tmp, "Linger.app")
            outer_exec = os.path.join(app, "Contents", "MacOS", "Linger")
            skydive_bundle = os.path.join(
                app, "Contents", "Resources", "skydive", "LingerSkydive.app"
            )
            skydive_exec = os.path.join(
                skydive_bundle, "Contents", "MacOS", "linger-skydive"
            )
            winshare_bundle = os.path.join(
                app, "Contents", "Resources", "computer", "LingerWindowShare.app"
            )
            winshare_exec = os.path.join(
                winshare_bundle, "Contents", "MacOS", "linger-window-share"
            )
            for p in (outer_exec, skydive_exec, winshare_exec):
                os.makedirs(os.path.dirname(p), exist_ok=True)
                with open(p, "wb") as f:
                    f.write(_thin_macho(0x0100000C))

            signing = mac_package.Signing(
                "rcodesign",
                developer_id="/tmp/dev.p12",
                password_file="/tmp/dev.pw",
                notary_key="/tmp/notary.json",
            )
            skydive_ent = os.path.join(mac_package.HERE, "skydive-entitlements.plist")
            nested_skydive_cmd = signing.nested_bundle_args(skydive_bundle, skydive_ent)
            self.assertIn("--for-notarization", nested_skydive_cmd)
            self.assertIn(
                "Contents/MacOS/linger-skydive:runtime", nested_skydive_cmd
            )
            self.assertIn(
                f"Contents/MacOS/linger-skydive:{skydive_ent}", nested_skydive_cmd
            )
            self.assertEqual(nested_skydive_cmd[-1], skydive_bundle)

            outer_cmd = signing.app_args(app)
            self.assertIn("Contents/MacOS/Linger:runtime", outer_cmd)
            self.assertIn(f"{mac_package.SKYDIVE_APP_EXEC}:runtime", outer_cmd)
            self.assertIn(
                f"{mac_package.SKYDIVE_APP_EXEC}:{skydive_ent}", outer_cmd
            )

            shallow_cmd = signing.app_args(app, shallow=True)
            self.assertIn("--shallow", shallow_cmd)
            self.assertIn(mac_package.SKYDIVE_APP_REL, shallow_cmd)
            self.assertIn(mac_package.WINDOW_SHARE_APP_REL, shallow_cmd)


class MacPackageC3BDualArchGateTest(unittest.TestCase):
    def test_canonical_skydive_bundle_constants_locked_single_location_g02(self):
        self.assertEqual(mac_package.SKYDIVE_APP, "LingerSkydive.app")
        self.assertEqual(mac_package.SKYDIVE_BUNDLE_ID, "com.heylinger.skydive")
        self.assertEqual(mac_package.SKYDIVE_EXECUTABLE, "linger-skydive")
        self.assertEqual(
            mac_package.SKYDIVE_APP_REL,
            "Contents/Resources/skydive/LingerSkydive.app",
        )
        self.assertEqual(
            mac_package.SKYDIVE_APP_EXEC,
            "Contents/Resources/skydive/LingerSkydive.app/Contents/MacOS/linger-skydive",
        )
        self.assertNotIn("Helpers", mac_package.SKYDIVE_APP_REL)

    def test_dual_arch_arm64_and_x64_entitlements_and_signing_parity_g01_g02_g03(self):
        import plistlib
        import shutil
        import subprocess
        import sys

        ent_plists = {}
        for plist_name in ("entitlements.plist", "skydive-entitlements.plist"):
            plist_path = os.path.join(mac_package.HERE, plist_name)
            self.assertTrue(os.path.isfile(plist_path), f"Missing {plist_path}")
            with open(plist_path, "rb") as fh:
                parsed = plistlib.load(fh)
            self.assertIsInstance(parsed, dict)
            ent_plists[plist_name] = parsed

        # G03: Both outer Linger.app entitlements and Skydive companion entitlements must declare audio-input
        self.assertTrue(
            ent_plists["entitlements.plist"].get("com.apple.security.device.audio-input")
        )
        self.assertTrue(
            ent_plists["skydive-entitlements.plist"].get(
                "com.apple.security.device.audio-input"
            )
        )

        # G03: Outer PRIVACY_USAGE and rendered companion Info.plist template in sync-open-skydive.mjs
        # MUST both declare all 4 TCC usage keys non-empty!
        required_tcc_keys = (
            "NSScreenCaptureUsageDescription",
            "NSMicrophoneUsageDescription",
            "NSSpeechRecognitionUsageDescription",
            "NSAppleEventsUsageDescription",
        )
        for key in required_tcc_keys:
            self.assertTrue(str(mac_package.PRIVACY_USAGE.get(key, "")).strip())

        repo_root = os.path.dirname(os.path.dirname(mac_package.DESKTOP))
        sync_script = os.path.join(repo_root, "scripts", "sync-open-skydive.mjs")
        with open(sync_script, "r", encoding="utf-8") as fh:
            sync_src = fh.read()
        for key in required_tcc_keys:
            self.assertIn(f"<key>{key}</key>", sync_src)

        has_mac_toolchain = (
            sys.platform == "darwin"
            and shutil.which("clang") is not None
            and shutil.which("codesign") is not None
            and shutil.which("lipo") is not None
        )

        for arch_name, clang_arch, lipo_arch, cpu_magic, wrong_arch in (
            ("arm64", "arm64", "arm64", 0x0100000C, "x64"),
            ("x64", "x86_64", "x86_64", 0x01000007, "arm64"),
        ):
            with tempfile.TemporaryDirectory() as tmp:
                app = os.path.join(tmp, f"Linger-{arch_name}.app")
                outer_exec = os.path.join(app, "Contents", "MacOS", "Linger")
                skydive_bundle = os.path.join(app, mac_package.SKYDIVE_APP_REL)
                skydive_exec = os.path.join(app, mac_package.SKYDIVE_APP_EXEC)
                winshare_bundle = os.path.join(app, mac_package.WINDOW_SHARE_APP_REL)
                winshare_exec = os.path.join(
                    winshare_bundle,
                    "Contents",
                    "MacOS",
                    mac_package.WINDOW_SHARE_EXECUTABLE,
                )
                c_src = os.path.join(tmp, "stub.c")
                with open(c_src, "w", encoding="utf-8") as fh:
                    fh.write("int main(void) { return 0; }\n")

                for p in (outer_exec, skydive_exec, winshare_exec):
                    os.makedirs(os.path.dirname(p), exist_ok=True)
                    if has_mac_toolchain:
                        subprocess.run(
                            [
                                "clang",
                                "-target",
                                f"{clang_arch}-apple-macos14.0",
                                c_src,
                                "-o",
                                p,
                            ],
                            check=True,
                        )
                    else:
                        with open(p, "wb") as fh:
                            fh.write(_thin_macho(cpu_magic))

                # P1-06: Exercise real outer `mac_package.update_plist` AND `stage_skydive_bundle` + `stage_window_share_bundle`
                # and verify the actual built `Linger.app/Contents/Info.plist` & `LingerSkydive.app/Contents/Info.plist` on disk!
                outer_plist_path = os.path.join(app, "Contents", "Info.plist")
                with open(outer_plist_path, "wb") as fh:
                    plistlib.dump(
                        {
                            "CFBundleName": "Electron",
                            "CFBundleExecutable": "Electron",
                            "CFBundleIdentifier": "com.github.Electron",
                            "CFBundlePackageType": "APPL",
                        },
                        fh,
                    )
                mac_package.update_plist(
                    outer_plist_path,
                    CFBundleName="Linger",
                    CFBundleDisplayName="Linger",
                    CFBundleExecutable="Linger",
                    CFBundleIdentifier=mac_package.BUNDLE_ID,
                    CFBundleShortVersionString="0.2.7",
                    CFBundleVersion="0.2.7",
                    LSMinimumSystemVersion=mac_package.MINIMUM_MACOS,
                    **mac_package.PRIVACY_USAGE,
                )
                staged_skydive_src = os.path.join(tmp, f"skydive-{arch_name}-bin")
                shutil.copy2(skydive_exec, staged_skydive_src)
                (Path(tmp) / mac_package.SKYDIVE_NOTICES).write_bytes(b"synthetic notices\n")
                staged_winshare_src = os.path.join(tmp, f"winshare-{arch_name}-bin")
                shutil.copy2(winshare_exec, staged_winshare_src)
                mac_package.stage_skydive_bundle(
                    os.path.join(app, "Contents", "Resources", "skydive"),
                    staged_skydive_src,
                    "0.2.7",
                )
                self.assertEqual(
                    (Path(skydive_bundle) / "Contents/Resources" / mac_package.SKYDIVE_NOTICES).read_bytes(),
                    b"synthetic notices\n",
                )
                mac_package.stage_window_share_bundle(
                    os.path.join(app, "Contents", "Resources", "computer"),
                    staged_winshare_src,
                    "0.2.7",
                )

                with open(outer_plist_path, "rb") as fh:
                    built_outer_plist = plistlib.load(fh)
                with open(
                    os.path.join(skydive_bundle, "Contents", "Info.plist"), "rb"
                ) as fh:
                    built_skydive_plist = plistlib.load(fh)

                for key in required_tcc_keys:
                    self.assertIn(key, built_outer_plist)
                    self.assertTrue(str(built_outer_plist[key]).strip())
                    self.assertIn(key, built_skydive_plist)
                    self.assertTrue(str(built_skydive_plist[key]).strip())

                # P1-02: Verify outer Linger executable AND staged nested helpers all enforce exact target arch!
                for bin_path in (outer_exec, skydive_exec, winshare_exec):
                    self.assertTrue(
                        mac_package.macho_contains_arch(bin_path, arch_name)
                    )
                    self.assertFalse(
                        mac_package.macho_contains_arch(bin_path, wrong_arch)
                    )

                if has_mac_toolchain:
                    # P2-02: Execute real inside-out codesign + lipo verification across nested helpers AND outer Linger.app!
                    outer_ent = os.path.join(mac_package.HERE, "entitlements.plist")
                    skydive_ent = os.path.join(
                        mac_package.HERE, "skydive-entitlements.plist"
                    )
                    for target_bundle, ent_path in (
                        (skydive_bundle, skydive_ent),
                        (winshare_bundle, outer_ent),
                        (app, outer_ent),
                    ):
                        subprocess.run(
                            [
                                "codesign",
                                "--force",
                                "--sign",
                                "-",
                                "--entitlements",
                                ent_path,
                                target_bundle,
                            ],
                            check=True,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                        )
                    for verified_bundle in (skydive_bundle, winshare_bundle, app):
                        subprocess.run(
                            [
                                "codesign",
                                "--verify",
                                "--deep",
                                "--strict",
                                verified_bundle,
                            ],
                            check=True,
                        )
                    for verified_bin in (outer_exec, skydive_exec, winshare_exec):
                        lipo_out = subprocess.check_output(
                            ["lipo", "-archs", verified_bin], text=True
                        ).split()
                        self.assertIn(lipo_arch, lipo_out)

                signing = mac_package.Signing(
                    "rcodesign",
                    developer_id="/tmp/dev.p12",
                    password_file="/tmp/dev.pw",
                    notary_key="/tmp/notary.json",
                )
                skydive_ent = os.path.join(
                    mac_package.HERE, "skydive-entitlements.plist"
                )
                nested_cmd = signing.nested_bundle_args(skydive_bundle, skydive_ent)
                self.assertIn("--for-notarization", nested_cmd)
                self.assertEqual(nested_cmd[-1], skydive_bundle)


if __name__ == "__main__":
    unittest.main()
