"use strict";

// Every TypeScript source under client/ must be type-checked: by a tsconfig's
// program, as a fragment of a joined file in a ratchet check, or as a source of
// a chunk in a ratchet check that names a chunk manifest.
// tsconfig.scene3d.json and tsconfig.host.json use include globs, so a new
// file is checked unless someone excludes it.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const runtimeRoot = path.resolve(__dirname, "../runtime");
const ts = require("../runtime/node_modules/typescript");
type RatchetCheck = { config: string; joined?: Record<string, string[]>; chunks?: string; chunksRoot?: string; scope?: string };
const ratchets: Record<string, RatchetCheck> = JSON.parse(fs.readFileSync(path.join(runtimeRoot, "typecheck-ratchets.json"), "utf8"));
const relative = (file: string): string => path.relative(runtimeRoot, file).split(path.sep).join("/");

function runtimeSources(dir: string = runtimeRoot): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...runtimeSources(full));
    else if (/\.(?:ts|mts|cts)$/.test(entry.name)) found.push(relative(full));
  }
  return found.sort();
}

// Every .ts file under client/, as a path relative to client/runtime.
const clientRoot = path.resolve(__dirname, "..");
function clientTypeScript(): string[] {
  return runtimeSources(clientRoot).filter((file) => file.endsWith(".ts"));
}

// The sources a chunk-manifest check compiles, as paths relative to client/runtime.
function chunkSources(check: RatchetCheck): string[] {
  if (!check.chunks) return [];
  const manifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, check.chunks), "utf8"));
  const found = new Set<string>();
  for (const chunk of manifest.chunks) {
    if (!chunk.sources.every((part: string) => part.endsWith(".ts"))) continue;
    for (const part of chunk.sources) found.add(relative(path.resolve(runtimeRoot, check.chunksRoot ?? ".", part)));
  }
  return [...found];
}

function checkedFiles(): Set<string> {
  const checked = new Set<string>();
  for (const config of ["tsconfig.json", "tsconfig.lit2d.json", ...Object.values(ratchets).map((check) => check.config)]) {
    for (const file of programFiles(config)) checked.add(file);
  }
  for (const check of Object.values(ratchets)) {
    for (const parts of Object.values(check.joined || {})) for (const part of parts) checked.add(part);
    for (const file of chunkSources(check)) checked.add(file);
  }
  return checked;
}

function programFiles(config: string): string[] {
  const parsed = ts.getParsedCommandLineOfConfigFile(path.join(runtimeRoot, config), {}, ts.sys);
  assert.deepEqual(parsed.errors, [], config + " has config errors");
  return parsed.fileNames.map(relative);
}

test("every client/runtime TypeScript source is type-checked", () => {
  const checked = checkedFiles();
  const unchecked = runtimeSources().filter((file) => !checked.has(file));
  assert.deepEqual(unchecked, [], "add these files to a tsconfig include glob, or join them in typecheck-ratchets.json");
});

test("every client TypeScript source is type-checked", () => {
  const checked = checkedFiles();
  const unchecked = clientTypeScript().filter((file) => !checked.has(file));
  assert.deepEqual(unchecked, [], "add these .ts files to a tsconfig include glob, a joined file, or a chunk in client/js/bootstrap-src/chunks.json");
});

// A bootstrap-src file that is in no bundle (15-scene-ir-schema-strict.ts is a
// development tool) is listed in tsconfig.bootstrap.json "files" instead.
test("every client/js/bootstrap-src source is in a chunk or in the bootstrap tsconfig", () => {
  const check = ratchets["bootstrap-src"];
  assert.ok(check?.chunks, "bootstrap-src ratchet missing");
  const known = new Set([...chunkSources(check), ...programFiles(check.config)]);
  const orphans = clientTypeScript().filter((file) => file.startsWith("../js/bootstrap-src/") && !known.has(file));
  assert.deepEqual(orphans, [], "a bootstrap-src file that no chunk lists is never built; add it to a chunk, list it in tsconfig.bootstrap.json, or delete it");
});

// navigationSources lists sourceFile("path") and sourceFile(constant) entries;
// every entry must resolve, so an alias cannot slip past the comparison.
function navigationBuildSources() {
  const main = fs.readFileSync(path.resolve(__dirname, "../../internal/runtimebundle/main.go"), "utf8");
  const block = /var navigationSources = \[\]source\{([\s\S]*?)\n\}/.exec(main);
  if (!block) throw new Error("navigationSources not found in internal/runtimebundle/main.go");
  const entries = [...block[1].matchAll(/sourceFile\(([^)]*)\)/g)].map((match) => match[1].trim());
  assert.ok(entries.length > 0, "navigationSources has no sourceFile entries");
  return entries.map((entry) => {
    let literal = /^"([^"]+)"$/.exec(entry)?.[1];
    if (!literal) {
      assert.match(entry, /^[A-Za-z_]\w*$/, "unreadable navigationSources entry " + entry);
      literal = new RegExp("\\b" + entry + "\\s*=\\s*\"([^\"]+)\"").exec(main)?.[1];
      if (!literal) throw new Error("cannot resolve navigationSources entry " + entry);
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
  assert.deepEqual(Object.values(ratchets["host-strict"].joined ?? {}), [fragments]);
});

test("runtime TypeScript sources never switch the checker off", () => {
  const offenders = runtimeSources().filter((file: string) => /@ts-nocheck\b/.test(fs.readFileSync(path.join(runtimeRoot, file), "utf8")));
  assert.deepEqual(offenders, [], "@ts-nocheck hides a file from every check; fix its errors or let the ratchet count them");
});

test("the type checks pin their ambient types and the host check is strict", () => {
  for (const config of ["tsconfig.json", "tsconfig.lit2d.json", "tsconfig.scene3d.json", ...Object.values(ratchets).map((check) => check.config)]) {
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
  for (const parts of Object.values(ratchets["host-strict"].joined ?? {})) {
    for (const part of parts) assert.ok(!program.has(part), part + " is checked twice");
  }
  for (const file of runtimeSources().filter((name) => /^(host|motion|wasm)\//.test(name) && !/\.test\.(?:ts|mts|cts)$/.test(name))) {
    const joined = Object.values(ratchets["host-strict"].joined ?? {}).flat();
    assert.ok(program.has(file) || joined.includes(file), file + " is outside the host ratchet");
  }
});

// Keep buildbootstrap's embedded-script registry in the strict program, including
// worklets and the cartridge source that must stay outside its served assets.
function embeddedBuildSources() {
  const source = fs.readFileSync(path.resolve(__dirname, "../../internal/runtimebundle/embedded_scripts.go"), "utf8");
  const block = /var embeddedScripts = \[\]embeddedScript\{([\s\S]*?)\n\}/.exec(source);
  if (!block) throw new Error("embeddedScripts registry missing");
  const entries = [...block[1].matchAll(/\{"([^"]+\.ts)",\s*"([^"]+\.js)"\}/g)];
  assert.equal(entries.length, 7, "all seven embedded scripts must remain in the registry");
  return entries.map((entry) => relative(path.resolve(__dirname, entry[1])));
}

test("every embedded TypeScript source has strict coverage without suppressions", () => {
  const check = ratchets["embedded-strict"];
  assert.ok(check, "embedded-strict ratchet missing");
  const config = ts.getParsedCommandLineOfConfigFile(path.join(runtimeRoot, check.config), {}, ts.sys);
  assert.equal(config.options.strict, true);
  assert.deepEqual(config.options.types, []);
  const sources = embeddedBuildSources(), program = new Set(programFiles(check.config));
  for (const file of sources) {
    assert.ok(program.has(file), file + " is outside embedded-strict");
    assert.doesNotMatch(fs.readFileSync(path.join(runtimeRoot, file), "utf8"), /@ts-(?:nocheck|ignore|expect-error)\b/);
  }
  assert.ok(sources.includes("../../gameboy/src/runtime.ts"));
  assert.ok(!sources.some((file) => file.includes("/assets/") || file.includes("/vendor/")));
  const pkg = JSON.parse(fs.readFileSync(path.join(runtimeRoot, "package.json"), "utf8"));
  assert.match(pkg.scripts.typecheck, /npm run typecheck:embedded-ratchet/);
  assert.match(pkg.scripts["typecheck:embedded-ratchet"], /typecheck-ratchet\.mts embedded-strict/);
});
