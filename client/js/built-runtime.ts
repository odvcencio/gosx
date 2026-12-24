"use strict";
// Built runtime output for Node tests and scripts.
//
// No bundle, source map or compressed sidecar is committed under client/js.
// The Go bundler compiles them into a cached runtime root (see
// runtimetest/cmd/root), and this module reads from it. Ask for an output by
// its source name, such as "bootstrap.js", "bootstrap-feature-scene3d.js.map"
// or "patch.js.gz". Set GOSX_BUILT_RUNTIME_ROOT to a root that
// `go run ./runtimetest/cmd/root` printed to skip the build step; `make
// test-js-node` does that once for every test process. Without it the first
// call runs the command (the Go compile cache makes later runs cheap).

const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");

const repoRoot = path.resolve(__dirname, "..", "..");
let files: Record<string, string> | null = null;
let root = "";

function load() {
  if (files) return;
  root = process.env.GOSX_BUILT_RUNTIME_ROOT || "";
  if (!root || !fs.existsSync(path.join(root, "runtime-test-files.json"))) {
    root = childProcess.execFileSync("go", ["run", "./runtimetest/cmd/root"], {
      cwd: repoRoot,
      env: { ...process.env, GOWORK: "off" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 1 << 20,
    }).trim();
    process.env.GOSX_BUILT_RUNTIME_ROOT = root; // child processes reuse it
  }
  files = JSON.parse(fs.readFileSync(path.join(root, "runtime-test-files.json"), "utf8"));
}

// builtPath returns the absolute path of a built output, or "" when the build
// produced no such file (a release build writes no map for some chunks).
function builtPath(name: string): string {
  load();
  const rel = files![name];
  return rel ? path.join(root, ...rel.split("/")) : "";
}

function hasBuilt(name: string): boolean {
  return builtPath(name) !== "";
}

function builtFile(name: string): string {
  const file = builtPath(name);
  if (!file) throw new Error(`no built runtime output ${JSON.stringify(name)}`);
  return file;
}

// readBuilt returns the output as text; pass a second argument of null for bytes.
function readBuilt(name: string, encoding?: NodeEncoding): string;
function readBuilt(name: string, encoding: null): NodeBuffer;
function readBuilt(name: string, encoding: NodeEncoding | null = "utf8") {
  return encoding === null ? fs.readFileSync(builtFile(name)) : fs.readFileSync(builtFile(name), encoding);
}

// builtRoot returns the built runtime root directory.
function builtRoot(): string {
  load();
  return root;
}

const shared = module.exports = { builtPath, hasBuilt, builtFile, readBuilt, builtRoot };
export type Exports = typeof shared;
