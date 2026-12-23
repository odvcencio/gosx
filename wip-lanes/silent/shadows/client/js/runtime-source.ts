"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ts = require("../runtime/node_modules/typescript");

// Paths are relative to client/js, matching the bootstrap source manifest.
// Fixtures evaluate JavaScript after erasing the runtime's TypeScript types.
function transpileRuntimeSource(file, source = fs.readFileSync(path.join(__dirname, file), "utf8")) {
  return ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

module.exports = { transpileRuntimeSource };
