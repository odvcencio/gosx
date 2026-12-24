"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ts = require("../runtime/node_modules/typescript");

// Many tests build the same unchanged sources, and each build takes seconds, so
// one process compiles each version of a file once.
const transpiled = new Map();

// Paths are relative to client/js, matching the bootstrap source manifest.
// Fixtures evaluate JavaScript after erasing the runtime's TypeScript types.
function transpileRuntimeSource(file, source = fs.readFileSync(path.join(__dirname, file), "utf8")) {
  const key = file + "\0" + source;
  let output = transpiled.get(key);
  if (output === undefined) {
    output = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    transpiled.set(key, output);
  }
  return output;
}

module.exports = { transpileRuntimeSource };
