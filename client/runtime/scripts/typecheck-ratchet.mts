#!/usr/bin/env node
// typecheck-ratchet.mts: per-file type-error ratchet for runtime sources.
//
// Usage:
//   node scripts/typecheck-ratchet.mts <check> [--write-baseline [--allow-shift]]
//
// Each check in typecheck-ratchets.json names a tsconfig and a checked-in
// baseline of type errors per file. The script compiles the tsconfig's
// program and counts, per file, each type error plus each ts-ignore or
// ts-expect-error comment (a suppressed error is still an error). A normal
// run fails unless every file's count equals its baseline exactly:
//   - a rise is a regression;
//   - a fall must be written into the baseline in the same change, so the
//     freed headroom cannot be spent again later;
//   - a file at zero leaves the baseline, so it stays fully checked.
// Syntax errors always fail: they stop the semantic check of the whole
// program, so they cannot count against an allowance.
//
// --write-baseline rewrites the baseline from the current counts when no file
// rises. Narrowing a shared declaration can move errors from one file to
// another; --allow-shift accepts such per-file rises when the total falls.
//
// Some runtime files are fragments of one script: the build joins them in
// order, so a fragment alone does not parse. A check lists those fragments as
// a joined file. The script compiles the joined text and counts each error
// against the fragment it came from.

import ts from "typescript";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(here, "..");

// "host-strict" joins the navigation fragments in the order cmd/buildbootstrap's
// navigationSources uses; client/js/runtime-typecheck-coverage.test.ts keeps
// the two in step.
interface Check { config: string; baseline: string; joined?: Record<string, string[]> }
const checks: Record<string, Check | undefined> = JSON.parse(readFileSync(path.join(runtimeRoot, "typecheck-ratchets.json"), "utf8"));

const args = process.argv.slice(2);
const writeBaseline = args.includes("--write-baseline");
const allowShift = args.includes("--allow-shift");
const name = args.find((arg) => !arg.startsWith("--"));
const check = checks[name!];
if (!check || (allowShift && !writeBaseline)) {
  console.error(`usage: typecheck-ratchet.mts <${Object.keys(checks).join("|")}> [--write-baseline [--allow-shift]]`);
  process.exit(2);
}

const relative = (file: string) => path.relative(runtimeRoot, file).split(path.sep).join("/");
const byName = ([a]: [string, number], [b]: [string, number]) => (a < b ? -1 : a > b ? 1 : 0);
const config = ts.getParsedCommandLineOfConfigFile(
  path.join(runtimeRoot, check.config), {},
  { ...ts.sys, onUnRecoverableConfigFileDiagnostic(diagnostic) {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  } },
)!;

// Each joined file maps to its fragments' text and start offsets.
const joined = new Map<string, { text: string; ranges: { file: string; start: number }[] }>();
for (const [joinedName, parts] of Object.entries(check.joined || {})) {
  let text = "";
  const ranges = [];
  for (const part of parts) {
    const source = readFileSync(path.join(runtimeRoot, part), "utf8");
    ranges.push({ file: part, start: text.length });
    text += source.endsWith("\n") ? source : source + "\n";
  }
  joined.set(path.join(runtimeRoot, joinedName), { text, ranges });
}
const fragments = new Set([...joined.values()].flatMap((entry) => entry.ranges.map((range) => range.file)));
for (const fragment of fragments) {
  if (config.fileNames.some((file) => relative(file) === fragment)) {
    throw new Error(`${check.config} must exclude ${fragment}; the ratchet checks it inside its joined file`);
  }
}

const host = ts.createCompilerHost(config.options);
// The strict test count must be reproducible in a standalone checkout.
// A parent workspace may install optional browser tools for its own apps.
// Let TypeScript resolve every package in this repo, and stop the ancestor
// search at its root so that those unrelated packages cannot change counts.
if (name === "tests-strict" && host.directoryExists) {
  const root = path.resolve(runtimeRoot, "../..");
  const external = new Set<string>();
  for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
    external.add(path.join(dir, "node_modules"));
    if (dir === path.dirname(dir)) break;
  }
  const exists = host.directoryExists.bind(host);
  host.directoryExists = dir => !external.has(path.resolve(dir)) && exists(dir);
}
const getSourceFile = host.getSourceFile.bind(host);
host.getSourceFile = (file, languageVersion, onError, shouldCreate) => {
  const entry = joined.get(path.resolve(file));
  if (entry) return ts.createSourceFile(file, entry.text, languageVersion, true);
  return getSourceFile(file, languageVersion, onError, shouldCreate);
};
const fileExists = host.fileExists.bind(host);
host.fileExists = (file) => joined.has(path.resolve(file)) || fileExists(file);

const program = ts.createProgram([...config.fileNames, ...joined.keys()], config.options, host);
const sourceName = (sourceFile: ts.SourceFile, position: number) => {
  const entry = joined.get(path.resolve(sourceFile.fileName));
  return entry ? entry.ranges.findLast((range) => range.start <= position)!.file : relative(sourceFile.fileName);
};
const describe = (diagnostic: ts.Diagnostic) => {
  const where = diagnostic.file ? `${sourceName(diagnostic.file, diagnostic.start || 0)}: ` : "";
  return where + ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
};

const fatal = [...config.errors, ...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics(), ...program.getSyntacticDiagnostics()];
if (fatal.length > 0) {
  for (const diagnostic of fatal) console.error(`ERROR (${name}): ${describe(diagnostic)}`);
  console.error(`\n${name}: config, global or syntax errors stop the type check; fix them first.`);
  process.exit(1);
}

const actual = new Map<string, number>();
const add = (file: string) => actual.set(file, (actual.get(file) || 0) + 1);
for (const diagnostic of program.getSemanticDiagnostics()) {
  if (!diagnostic.file) throw new Error(describe(diagnostic));
  add(sourceName(diagnostic.file, diagnostic.start || 0));
}
const suppression = /@ts-(?:ignore|expect-error)\b/g;
for (const sourceFile of program.getSourceFiles()) {
  const file = relative(sourceFile.fileName);
  if (program.isSourceFileDefaultLibrary(sourceFile)) continue;
  if (file.includes("node_modules/")) continue;
  for (const match of sourceFile.text.matchAll(suppression)) add(sourceName(sourceFile, match.index));
}

const baselinePath = path.join(runtimeRoot, check.baseline);
const baseline: Record<string, number> | null = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;
if (!baseline && !writeBaseline) {
  console.error(`${name}: ${check.baseline} is missing; create it with --write-baseline.`);
  process.exit(1);
}
for (const [file, count] of Object.entries(baseline || {})) {
  if (!Number.isInteger(count) || count <= 0) {
    console.error(`${name}: ${check.baseline} lists ${file} with ${JSON.stringify(count)}; counts are positive integers.`);
    process.exit(1);
  }
}

const rises = [];
const falls = [];
for (const file of new Set([...actual.keys(), ...Object.keys(baseline || {})])) {
  const before = baseline ? baseline[file] || 0 : 0;
  const after = actual.get(file) || 0;
  if (baseline && after > before) rises.push(`${file} went from ${before} to ${after} error(s).`);
  if (after < before) falls.push(`${file} went from ${before} to ${after} error(s).`);
}
rises.sort();
falls.sort();
const total = (counts: Iterable<number>) => [...counts].reduce((a, b) => a + b, 0);
const before = total(Object.values(baseline || {}));
const after = total(actual.values());

if (writeBaseline) {
  if (rises.length > 0 && !(allowShift && after < before)) {
    for (const rise of rises) console.error(`REGRESSION (${name}): ${rise}`);
    console.error(`\n${name}: the baseline only falls. --allow-shift accepts per-file rises only when the total falls (${before} -> ${after}).`);
    process.exit(1);
  }
  for (const rise of rises) console.log(`shifted (${name}): ${rise}`);
  const sorted = Object.fromEntries([...actual.entries()].sort(byName));
  writeFileSync(baselinePath, JSON.stringify(sorted, null, 2) + "\n");
  console.log(`Wrote ${check.baseline}: ${actual.size} file(s), ${after} error(s) (was ${before}).`);
  process.exit(0);
}

if (rises.length > 0 || falls.length > 0) {
  for (const rise of rises) console.error(`REGRESSION (${name}): ${rise}`);
  for (const fall of falls) console.error(`LOWER THE BASELINE (${name}): ${fall}`);
  console.error(`\n${name} ratchet failed. Fix new errors; record falls with: node scripts/typecheck-ratchet.mts ${name} --write-baseline`);
  process.exit(1);
}
console.log(`${name} ratchet OK: ${after} error(s), matching the baseline.`);
