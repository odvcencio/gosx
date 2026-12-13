#!/usr/bin/env python3
"""Release bundle contract tests using tiny fixture payloads."""

import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest import mock

MODULE_PATH = Path(__file__).with_name("package-browser-runtime.py")
spec = importlib.util.spec_from_file_location("browser_runtime_package", MODULE_PATH)
package = importlib.util.module_from_spec(spec)
spec.loader.exec_module(package)


class BundleTests(unittest.TestCase):
    def setUp(self):
        if os.environ.get("GOSX_TEST_KEEP_GIT_FIXTURES") == "1":
            self.root = Path(tempfile.mkdtemp(prefix="gosx-runtime-test-"))
        else:
            self.temp = tempfile.TemporaryDirectory()
            self.addCleanup(self.temp.cleanup)
            self.root = Path(self.temp.name)
        self.source = self.root / "source"
        self.wasm = self.root / "wasm"
        self.wasm.mkdir()
        js = self.source / "client/js"
        (js / "bootstrap-src").mkdir(parents=True)
        (self.source / "THIRD_PARTY_NOTICES.md").write_text("MIT License\nCopyright (c) 2026 Shikhar\n")
        host = self.source / "client/runtime/host"
        host.mkdir(parents=True)
        (js / "bootstrap-src/chunks.json").write_text(json.dumps({
            "chunks": [
                {"name": "bootstrap-runtime.js", "requires": ["../runtime/host/host-compat.js"]},
                {"name": "bootstrap-feature-scene3d.js"},
            ],
            "embedded": [{"name": "../runtime/host/host-compat.js"}],
        }))
        for suffix in ("", ".br", ".gz"):
            (host / ("host-compat.js" + suffix)).write_text("// compatibility\n")
        # No bundle is committed: the packager reads them from a separate
        # directory that `buildbootstrap --emit` fills.
        self.js_dir = self.root / "emitted"
        self.js_dir.mkdir()
        for name in ("bootstrap-runtime.js", "bootstrap-feature-scene3d.js"):
            for suffix in ("", ".br", ".gz", ".map"):
                (self.js_dir / (name + suffix)).write_text(f"// {name}{suffix}\n")
        for name in package.WASM_FILES:
            (self.wasm / name).write_bytes(name.encode())
            if name.endswith(".wasm"):
                for suffix in (".br", ".gz"):
                    (self.wasm / (name + suffix)).write_bytes((name + suffix).encode())
        subprocess.run(["git", "init", "-q", str(self.source)], check=True)
        subprocess.run(["git", "-C", str(self.source), "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture"], check=True)
        self.commit = subprocess.check_output(["git", "-C", str(self.source), "rev-parse", "HEAD"], text=True).strip()
        self.archive = self.root / "bundle.tar.gz"

    def pack(self):
        package.pack(type("Args", (), {"source": str(self.source), "wasm_dir": str(self.wasm), "js_dir": str(self.js_dir), "tag": "v1.2.3", "commit": self.commit, "output": str(self.archive)})())

    def verify(self, archive):
        package.verify(type("Args", (), {"source": self.source, "archive": archive, "tag": "v1.2.3", "commit": self.commit})())

    def set_scene3d_map_policy(self, policy):
        manifest = self.source / "client/js/bootstrap-src/chunks.json"
        chunks = json.loads(manifest.read_text())
        chunks["chunks"][1]["sourceMap"] = policy
        manifest.write_text(json.dumps(chunks))

    def test_complete_bundle_round_trip(self):
        self.pack()
        self.verify(self.archive)
        with tarfile.open(self.archive, "r:gz") as tar:
            names = {member.name for member in tar.getmembers()}
        expected = {"manifest.json", "THIRD_PARTY_NOTICES.md"}
        expected |= {f"client/runtime/host/host-compat.js{suffix}" for suffix in ("", ".br", ".gz")}
        expected |= {f"client/js/{name}{suffix}" for name in ("bootstrap-runtime.js", "bootstrap-feature-scene3d.js") for suffix in ("", ".br", ".gz", ".map")}
        expected |= {f"wasm/{name}" for name in package.WASM_FILES}
        expected |= {f"wasm/{name}{suffix}" for name in package.WASM_FILES if name.endswith(".wasm") for suffix in (".br", ".gz")}
        self.assertEqual(names, expected)

    def test_historical_committed_layout_without_notices(self):
        # Older tags (e.g. v0.62.0) commit their bundles under client/js,
        # ship no THIRD_PARTY_NOTICES.md, and omit some production chunk
        # maps. Packaging must use the tagged bundles as-is.
        (self.source / "THIRD_PARTY_NOTICES.md").unlink()
        js = self.source / "client/js"
        (js / "bootstrap.js").write_text("// committed bundle marker\n")
        for name in ("bootstrap-runtime.js", "bootstrap-feature-scene3d.js"):
            for suffix in ("", ".br", ".gz", ".map"):
                if name == "bootstrap-feature-scene3d.js" and suffix == ".map":
                    continue
                (js / (name + suffix)).write_text(f"// committed {name}{suffix}\n")
        args = type("Args", (), {
            "source": str(self.source),
            "wasm_dir": str(self.wasm),
            "js_dir": str(js),
            "tag": "v1.2.3",
            "commit": self.commit,
            "output": str(self.archive),
        })()
        package.pack(args)
        package.verify(type("Args", (), {
            "source": self.source, "archive": self.archive,
            "tag": "v1.2.3", "commit": self.commit,
        })())
        with tarfile.open(self.archive, "r:gz") as tar:
            names = set(tar.getnames())
        self.assertNotIn("THIRD_PARTY_NOTICES.md", names)
        self.assertIn("client/js/bootstrap-runtime.js", names)
        self.assertIn("client/js/bootstrap-runtime.js.map", names)
        self.assertNotIn("client/js/bootstrap-feature-scene3d.js.map", names)

    def test_reject_missing_runtime_file(self):
        (self.wasm / "gosx-runtime-engine.wasm").unlink()
        with self.assertRaisesRegex(ValueError, "missing or nonregular runtime asset"):
            self.pack()
        self.assertFalse(self.archive.exists())

    def test_reject_missing_embedded_dependency(self):
        (self.source / "client/runtime/host/host-compat.js").unlink()
        with self.assertRaisesRegex(ValueError, "missing or nonregular runtime asset.*host-compat"):
            self.pack()
        self.assertFalse(self.archive.exists())

    def test_verify_rejects_dependency_omitted_from_archive_and_inventory(self):
        self.pack()
        altered = self.root / "incomplete.tar.gz"
        missing = "client/runtime/host/host-compat.js"
        with tarfile.open(self.archive, "r:gz") as original, tarfile.open(altered, "w:gz") as rewritten:
            for member in original.getmembers():
                if member.name == missing:
                    continue
                data = original.extractfile(member).read()
                if member.name == "manifest.json":
                    manifest = json.loads(data)
                    del manifest["files"][missing]
                    data = json.dumps(manifest).encode()
                package.tar_entry(rewritten, member.name, data)
        with self.assertRaisesRegex(ValueError, "missing browser assets.*host-compat"):
            self.verify(altered)

    def test_debug_only_map_excluded_whether_present_or_absent(self):
        self.set_scene3d_map_policy("debug-only")
        source_map = self.js_dir / "bootstrap-feature-scene3d.js.map"
        for present in (True, False):
            with self.subTest(present=present):
                if not present:
                    source_map.unlink()
                self.pack()
                self.verify(self.archive)
                with tarfile.open(self.archive, "r:gz") as tar:
                    self.assertNotIn("client/js/bootstrap-feature-scene3d.js.map", tar.getnames())
                    self.assertIn("client/js/bootstrap-runtime.js.map", tar.getnames())
                self.archive.unlink()

    def test_reject_missing_required_map(self):
        (self.js_dir / "bootstrap-runtime.js.map").unlink()
        with self.assertRaisesRegex(ValueError, "missing or nonregular runtime asset"):
            self.pack()
        self.assertFalse(self.archive.exists())

    def test_debug_only_policy_keeps_sidecars_required(self):
        self.set_scene3d_map_policy("debug-only")
        (self.js_dir / "bootstrap-feature-scene3d.js.br").unlink()
        with self.assertRaisesRegex(ValueError, "missing or nonregular runtime asset"):
            self.pack()
        self.assertFalse(self.archive.exists())

    def test_reject_unknown_map_policy(self):
        self.set_scene3d_map_policy("skip-all")
        with self.assertRaisesRegex(ValueError, "unsupported sourceMap policy"):
            self.pack()
        self.assertFalse(self.archive.exists())

    def test_committed_chunk_manifest_matches_release_assets(self):
        source = MODULE_PATH.parent.parent
        chunks = json.loads((source / "client/js/bootstrap-src/chunks.json").read_text())
        # No bundle is committed, so stand in for `buildbootstrap --emit` with
        # one file per name, suffix and chunk that the real manifest lists.
        emitted = self.root / "manifest-emitted"
        emitted.mkdir()
        for entry in chunks["chunks"]:
            for suffix in ("", ".br", ".gz", ".map"):
                (emitted / (entry["name"] + suffix)).write_text("// emitted\n")
        files = package.browser_files(source, self.wasm, emitted)
        self.assertEqual(files["THIRD_PARTY_NOTICES.md"], (source / "THIRD_PARTY_NOTICES.md").read_bytes())
        for entry in chunks["chunks"]:
            name = entry["name"]
            for suffix in ("", ".br", ".gz"):
                self.assertIn(f"client/js/{name}{suffix}", files)
            self.assertEqual(f"client/js/{name}.map" in files, entry.get("sourceMap", "") != "debug-only")
        for entry in chunks["embedded"]:
            name = Path(entry["name"]).name
            for suffix in ("", ".br", ".gz"):
                self.assertIn(f"client/runtime/host/{name}{suffix}", files)

    def test_reject_wrong_commit(self):
        with self.assertRaisesRegex(ValueError, "does not match release commit"):
            package.pack(type("Args", (), {"source": str(self.source), "wasm_dir": str(self.wasm), "js_dir": str(self.js_dir), "tag": "v1.2.3", "commit": "0" * 40, "output": str(self.archive)})())

    def test_reject_modified_content(self):
        self.pack()
        altered = self.root / "altered.tar.gz"
        with tarfile.open(self.archive, "r:gz") as original, tarfile.open(altered, "w:gz") as rewritten:
            for member in original.getmembers():
                data = original.extractfile(member).read()
                if member.name == "client/js/bootstrap-runtime.js":
                    data += b"changed"
                member.size = len(data)
                rewritten.addfile(member, io.BytesIO(data))
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            self.verify(altered)


class NoticeTests(unittest.TestCase):
    def test_notice_is_packaged_and_required(self):
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp)
            wasm = source / "wasm"
            wasm.mkdir()
            for name in package.WASM_FILES:
                (wasm / name).write_bytes(b"fixture")
            notice = source / "THIRD_PARTY_NOTICES.md"
            notice.write_bytes(b"MIT License\nCopyright (c) 2026 Shikhar\n")
            with mock.patch.object(package, "browser_js_paths", return_value=[]):
                self.assertEqual(package.browser_files(source, wasm, source)[notice.name], notice.read_bytes())
                notice.unlink()
                with self.assertRaisesRegex(ValueError, "missing or nonregular runtime asset"):
                    package.browser_files(source, wasm, source)


if __name__ == "__main__":
    unittest.main()
