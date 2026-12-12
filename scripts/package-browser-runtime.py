#!/usr/bin/env python3
"""Package and verify the complete, versioned GoSX browser runtime release asset."""

import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile

WASM_FILES = (
    "gosx-runtime-core.wasm",
    "gosx-runtime-engine.wasm",
    "gosx-runtime-collab.wasm",
    "gosx-runtime.wasm",
    "gosx-runtime-islands.wasm",
    "wasm_exec.js",
    "standard-go-wasm_exec.js",
)
# hls.js is pinned in internal/vendorlock/vendor.lock.json and fetched by the
# gosx CLI into each build; the archive carries no vendored third-party file.
EXTRA_JS = ()
TAG_PATTERN = re.compile(r"v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\Z")
SHA_PATTERN = re.compile(r"[0-9a-f]{40}\Z")
SCHEMA = "gosx.browser-runtime.v1"
SOURCE_ROOT = Path(__file__).resolve().parent.parent
HOST_PREFIX = "../runtime/host/"
JS_DIR = "client/js"
HOST_DIR = "client/runtime/host"
JS_NAME = r"[A-Za-z0-9][A-Za-z0-9._-]*\.js"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_regular(path):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"missing or nonregular runtime asset: {path}")
    return path.read_bytes()


def browser_js_paths(source):
    chunks = json.loads(read_regular(source / JS_DIR / "bootstrap-src/chunks.json"))
    embedded = chunks.get("embedded", [])
    entries = chunks["chunks"] + embedded
    names = {entry["name"] for entry in entries}
    if not chunks["chunks"] or len(entries) != len(names):
        raise ValueError("empty or duplicate browser chunk names")
    paths = [f"{JS_DIR}/{name}" for name in EXTRA_JS]
    for group, prefix, directory in ((chunks["chunks"], "", JS_DIR), (embedded, HOST_PREFIX, HOST_DIR)):
        for entry in group:
            name = entry["name"]
            if not re.fullmatch(re.escape(prefix) + JS_NAME, name):
                raise ValueError(f"unsafe browser chunk name: {name!r}")
            if not names.issuperset(entry.get("requires", [])):
                raise ValueError(f"unknown browser dependency for chunk {name!r}")
            policy = entry.get("sourceMap", "")
            if policy not in ("", "debug-only"):
                raise ValueError(f"unsupported sourceMap policy for chunk {name!r}")
            suffixes = ("", ".br", ".gz")
            # Embedded scripts ship without maps. Release chunks with a
            # debug-only map also omit it from the release output.
            if not prefix and policy != "debug-only":
                suffixes += (".map",)
            for suffix in suffixes:
                paths.append(f"{directory}/{name.removeprefix(prefix)}{suffix}")
    return paths


def historical_layout(source):
    """True for tags that committed their bundles under client/js.

    Those trees have a committed client/js/bootstrap.js, may lack
    THIRD_PARTY_NOTICES.md, and omit some production chunk source maps.
    """
    return (Path(source) / JS_DIR / "bootstrap.js").is_file()


def expected_browser_js_paths(source):
    paths = browser_js_paths(source)
    if historical_layout(source):
        paths = [
            path for path in paths
            if not path.endswith(".map") or (Path(source) / path).is_file()
        ]
    return paths


def expected_notices(source):
    if historical_layout(source) and not (Path(source) / "THIRD_PARTY_NOTICES.md").is_file():
        return set()
    return {"THIRD_PARTY_NOTICES.md"}


def browser_files(source, wasm_dir, js_dir):
    """Read the runtime files.

    No bundle is committed: js_dir holds the compiled client/js outputs, from
    `go run ./cmd/buildbootstrap --emit DIR`. The vendored hls.js and the
    embedded host scripts still come from the source checkout.
    """
    paths = expected_browser_js_paths(source)
    js_dir = Path(js_dir)
    files = {f"wasm/{name}": read_regular(wasm_dir / name) for name in WASM_FILES}
    # build-runtime writes these only when compression reduces transfer size.
    for name in WASM_FILES:
        if not name.endswith(".wasm"):
            continue
        for suffix in (".br", ".gz"):
            sidecar = wasm_dir / (name + suffix)
            if sidecar.exists() or sidecar.is_symlink():
                files[f"wasm/{name}{suffix}"] = read_regular(sidecar)
    js_prefix = JS_DIR + "/"
    vendor_prefix = JS_DIR + "/vendor/"
    files.update(
        (path, read_regular(js_dir / path.removeprefix(js_prefix) if path.startswith(js_prefix) and not path.startswith(vendor_prefix) else source / path))
        for path in paths
    )
    for name in expected_notices(source):
        files[name] = read_regular(source / name)
    return files


def tar_entry(tar, name, data):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = 0o644
    info.mtime = 0
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    tar.addfile(info, io.BytesIO(data))


def pack(args):
    if not TAG_PATTERN.fullmatch(args.tag) or not SHA_PATTERN.fullmatch(args.commit):
        raise ValueError("expected stable vMAJOR.MINOR.PATCH tag and full commit SHA")
    source = Path(args.source).resolve(strict=True)
    wasm_dir = Path(args.wasm_dir).resolve(strict=True)
    actual = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
    if actual != args.commit:
        raise ValueError(f"source checkout {actual} does not match release commit {args.commit}")
    files = browser_files(source, wasm_dir, Path(args.js_dir).resolve(strict=True))
    manifest = {
        "schema": SCHEMA,
        "tag": args.tag,
        "commit": args.commit,
        "repository": "odvcencio/gosx",
        "files": {name: {"sha256": digest(data), "bytes": len(data)} for name, data in sorted(files.items())},
    }
    manifest_data = (json.dumps(manifest, sort_keys=True, indent=2) + "\n").encode()
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.exists() or output.is_symlink():
        raise ValueError(f"refusing to replace runtime bundle: {output}")
    try:
        with output.open("xb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0, filename="") as zipped:
            with tarfile.open(fileobj=zipped, mode="w") as tar:
                for name, data in sorted(files.items()):
                    tar_entry(tar, name, data)
                tar_entry(tar, "manifest.json", manifest_data)
        verify(argparse.Namespace(archive=str(output), tag=args.tag, commit=args.commit, source=source))
    except Exception:
        output.unlink(missing_ok=True)
        raise
    print(f"{output}: {len(files)} runtime files, sha256 {digest(output.read_bytes())}")


def verify(args):
    archive = Path(args.archive)
    with tarfile.open(archive, "r:gz") as tar:
        members = tar.getmembers()
        names = [member.name for member in members]
        if len(names) != len(set(names)) or "manifest.json" not in names:
            raise ValueError("runtime bundle has duplicate names or no manifest")
        if any(not member.isfile() or member.issym() or member.islnk() or member.name.startswith("/") or ".." in Path(member.name).parts for member in members):
            raise ValueError("runtime bundle contains an unsafe member")
        manifest = json.load(tar.extractfile("manifest.json"))
        if manifest.get("schema") != SCHEMA or manifest.get("tag") != args.tag or manifest.get("commit") != args.commit:
            raise ValueError("runtime bundle release identity mismatch")
        expected = set(manifest.get("files", {})) | {"manifest.json"}
        if set(names) != expected or not set(f"wasm/{name}" for name in WASM_FILES) <= expected:
            raise ValueError("runtime bundle file set mismatch")
        missing = (set(expected_browser_js_paths(Path(args.source))) | expected_notices(Path(args.source))) - expected
        if missing:
            raise ValueError("runtime bundle is missing browser assets: " + ", ".join(sorted(missing)))
        for name, entry in manifest["files"].items():
            data = tar.extractfile(name).read()
            if len(data) != entry["bytes"] or digest(data) != entry["sha256"]:
                raise ValueError(f"runtime bundle checksum mismatch: {name}")
    print(f"verified {archive}: {len(manifest['files'])} files for {args.tag} @ {args.commit}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    p = sub.add_parser("pack")
    p.add_argument("--source", required=True)
    p.add_argument("--wasm-dir", required=True)
    p.add_argument("--js-dir", required=True, help="compiled bundles from go run ./cmd/buildbootstrap --emit")
    p.add_argument("--tag", required=True)
    p.add_argument("--commit", required=True)
    p.add_argument("--output", required=True)
    v = sub.add_parser("verify")
    v.add_argument("--archive", required=True)
    v.add_argument("--source", default=SOURCE_ROOT, help="release checkout containing the browser chunk manifest")
    v.add_argument("--tag", required=True)
    v.add_argument("--commit", required=True)
    args = parser.parse_args()
    try:
        (pack if args.action == "pack" else verify)(args)
    except (ValueError, OSError, KeyError, json.JSONDecodeError, tarfile.TarError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"package-browser-runtime: {error}\n")


if __name__ == "__main__":
    main()
