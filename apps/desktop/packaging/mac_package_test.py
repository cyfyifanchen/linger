import os
import struct
import tempfile
import unittest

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


if __name__ == "__main__":
    unittest.main()
