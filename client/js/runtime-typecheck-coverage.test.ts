"use strict";

// Every TypeScript source under client/runtime must be type-checked: by a
// tsconfig's program, or as a fragment of a joined file in a ratchet check.
// tsconfig.scene3d.json and tsconfig.host.json use include globs, so a new
// file is checked unless someone excludes it.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const runtimeRoot = path.resolve(__dirname, "../runtime");
const ts = require("../runtime/node_modules/typescript");
const ratchets = JSON.parse(fs.readFileSync(path.join(runtimeRoot, "typecheck-ratchets.json"), "utf8"));
const relative = (file) => path.relative(runtimeRoot, file).split(path.sep).join("/");

function runtimeSources(dir = runtimeRoot) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...runtimeSources(full));
    else if (/\.(?:ts|mts|cts)$/.test(entry.name)) found.push(relative(full));
  }
  return found.sort();
}

function programFiles(config) {
  const parsed = ts.getParsedCommandLineOfConfigFile(path.join(runtimeRoot, config), {}, ts.sys);
  assert.deepEqual(parsed.errors, [], config + " has config errors");
  return parsed.fileNames.map(relative);
}

test("every client/runtime TypeScript source is type-checked", () => {
  const checked = new Set();
  for (const config of ["tsconfig.json", "tsconfig.scene3d.json", "tsconfig.host.json", "tsconfig.tests.json"]) {
    for (const file of programFiles(config)) checked.add(file);
  }
  for (const check of Object.values(ratchets)) {
    for (const parts of Object.values(check.joined || {})) for (const part of parts) checked.add(part);
  }
  const unchecked = runtimeSources().filter((file) => !checked.has(file));
  assert.deepEqual(unchecked, [], "add these files to a tsconfig include glob, or join them in typecheck-ratchets.json");
});

// navigationSources lists sourceFile("path") and sourceFile(constant) entries;
// every entry must resolve, so an alias cannot slip past the comparison.
function navigationBuildSources() {
  const main = fs.readFileSync(path.resolve(__dirname, "../../cmd/buildbootstrap/main.go"), "utf8");
  const block = /var navigationSources = \[\]source\{([\s\S]*?)\n\}/.exec(main);
  assert.ok(block, "navigationSources not found in cmd/buildbootstrap/main.go");
  const entries = [...block[1].matchAll(/sourceFile\(([^)]*)\)/g)].map((match) => match[1].trim());
  assert.ok(entries.length > 0, "navigationSources has no sourceFile entries");
  return entries.map((entry) => {
    let literal = /^"([^"]+)"$/.exec(entry)?.[1];
    if (!literal) {
      assert.match(entry, /^[A-Za-z_]\w*$/, "unreadable navigationSources entry " + entry);
      literal = new RegExp("\\b" + entry + "\\s*=\\s*\"([^\"]+)\"").exec(main)?.[1];
      assert.ok(literal, "cannot resolve navigationSources entry " + entry);
    }
    assert.match(literal, /^\.\.\/runtime\//, "navigationSources entry outside client/runtime: " + literal);
    return literal.slice("../runtime/".length);
  });
}

test("the host ratchet joins the navigation fragments in build order", () => {
  const built = navigationBuildSources();
  const program = new Set(programFiles(ratchets["host-strict"].config));
  // Self-contained scripts at the front of the bundle (disclosure.ts) parse
  // alone and are checked in the program; the rest are joined fragments.
  const standalone = built.filter((file) => program.has(file));
  const fragments = built.slice(standalone.length);
  assert.deepEqual(built.slice(0, standalone.length), standalone, "a standalone script sits between joined fragments");
  assert.deepEqual(Object.values(ratchets["host-strict"].joined), [fragments]);
});

test("runtime TypeScript sources never switch the checker off", () => {
  const offenders = runtimeSources().filter((file) => /@ts-nocheck\b/.test(fs.readFileSync(path.join(runtimeRoot, file), "utf8")));
  assert.deepEqual(offenders, [], "@ts-nocheck hides a file from every check; fix its errors or let the ratchet count them");
});

test("the type checks pin their ambient types and the host check is strict", () => {
  for (const config of ["tsconfig.json", "tsconfig.scene3d.json", "tsconfig.host.json", "tsconfig.scene3d.ratchet.json", "tsconfig.tests.json"]) {
    const parsed = ts.getParsedCommandLineOfConfigFile(path.join(runtimeRoot, config), {}, ts.sys);
    assert.deepEqual(parsed.options.types, [], config + " must set types: [] so installed @types packages cannot change results");
  }
  const host = ts.getParsedCommandLineOfConfigFile(path.join(runtimeRoot, "tsconfig.host.json"), {}, ts.sys);
  assert.equal(host.options.strict, true);
  const ratchet = ts.getParsedCommandLineOfConfigFile(path.join(runtimeRoot, "tsconfig.scene3d.ratchet.json"), {}, ts.sys);
  assert.equal(ratchet.options.noImplicitAny, true);
  const tests = ts.getParsedCommandLineOfConfigFile(path.join(runtimeRoot, "tsconfig.tests.json"), {}, ts.sys);
  assert.equal(tests.options.strict, true);
  assert.equal(tests.options.erasableSyntaxOnly, true);
  assert.equal(tests.options.noEmit, true);
  assert.equal(tests.options.allowImportingTsExtensions, true);
});

test("the host ratchet program excludes exactly its joined fragments", () => {
  const program = new Set(programFiles(ratchets["host-strict"].config));
  for (const parts of Object.values(ratchets["host-strict"].joined)) {
    for (const part of parts) assert.ok(!program.has(part), part + " is checked twice");
  }
  for (const file of runtimeSources().filter((name) => /^(host|motion|wasm)\//.test(name) && !/\.test\.(?:ts|mts|cts)$/.test(name))) {
    const joined = Object.values(ratchets["host-strict"].joined).flat();
    assert.ok(program.has(file) || joined.includes(file), file + " is outside the host ratchet");
  }
});
