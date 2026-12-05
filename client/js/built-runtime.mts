// Typed ESM entry for built-runtime.ts, for .mts tests and scripts.
//
// built-runtime.ts is CommonJS (it uses require and __dirname) so the .ts and
// .cts tests can require it. TypeScript sees no exports in a CommonJS .ts file
// that assigns module.exports, so an .mts importer would gain a type error.
// This file loads the same module once and gives it typed exports.

import { createRequire } from "node:module";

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
