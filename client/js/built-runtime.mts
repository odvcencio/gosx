// Typed ESM entry for built-runtime.ts, for .mts tests and scripts.
//
// built-runtime.ts is CommonJS (it uses require and __dirname) so the .ts and
// .cts tests can require it. TypeScript sees no exports in a CommonJS .ts file
// that assigns module.exports, so an .mts importer would gain a type error.
// This file loads the same module once and gives it typed exports.

import { createRequire } from "node:module";
import fs from "node:fs";

type BuiltRuntime = {
  builtPath(name: string): string;
  hasBuilt(name: string): boolean;
  builtFile(name: string): string;
  // A string by default, bytes when encoding is null.
  readBuilt(name: string, encoding?: string | null): any;
  builtRoot(): string;
};

const impl = createRequire(import.meta.url)("./built-runtime.ts") as BuiltRuntime;

export const { builtPath, hasBuilt, builtFile, readBuilt, builtRoot } = impl;

type BootstrapChunks = {
  chunks: Array<{ name: string; sources: string[] }>;
};

let cachedBootstrapAuthoredSources: string[] | null = null;

/**
 * Ordered authored sources for the built `bootstrap.js` chunk, read from
 * `bootstrap-src/chunks.json` (relative to this file in `client/js`).
 * Release builds emit `bootstrap.js.map` only in debug builds, so tests
 * must not depend on it. Entries such as `../runtime/...` resolve
 * relative to `client/js` via `new URL(relative, import.meta.url)`.
 */
export function readBootstrapAuthoredSources(): string[] {
  if (cachedBootstrapAuthoredSources !== null) return cachedBootstrapAuthoredSources;
  const chunks = JSON.parse(
    fs.readFileSync(new URL("./bootstrap-src/chunks.json", import.meta.url), "utf8"),
  ) as BootstrapChunks;
  const chunk = chunks.chunks.find((c) => c.name === "bootstrap.js");
  if (!chunk) throw new Error("bootstrap-src/chunks.json has no bootstrap.js chunk");
  cachedBootstrapAuthoredSources = chunk.sources.map((relative) =>
    fs.readFileSync(new URL(relative, import.meta.url), "utf8"),
  );
  return cachedBootstrapAuthoredSources;
}
