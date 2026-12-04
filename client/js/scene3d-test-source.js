"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ts = require("../runtime/node_modules/typescript");

function transpileScene3DSource(file, source = fs.readFileSync(path.join(__dirname, file), "utf8")) {
  if (file.endsWith("/optional-chunks.ts")) source = fs.readFileSync(path.join(__dirname, "../runtime/generated/scene-chunks.ts"), "utf8") + "\n" + source;
  if (/\/(script-loader|optional-chunks)\.ts$/.test(file)) source = fs.readFileSync(path.join(__dirname, "../runtime/host/compatibility.ts"), "utf8") + "\n" + source;
  return ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

// Exercise private helpers with the same host bindings as the shipped leaf.
function sceneFactoryProbe(file, factory, probe, host = "globalThis") {
  const source = fs.readFileSync(path.join(__dirname, file), "utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const declaration = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === factory);
  const result = declaration?.body.statements.findLast(ts.isReturnStatement);
  if (!result) throw new Error("missing factory return in " + file);
  const offset = result.getStart(tree);
  return transpileScene3DSource(file, source.slice(0, offset) + probe + "\n" + source.slice(offset))
    + (host === null ? "" : "\n" + factory + "(" + host + ");");
}

function sceneControlFormsProbe(probe) {
  return sceneFactoryProbe("bootstrap-src/scene3d-control-forms.ts", "createSceneControlForms", probe);
}

module.exports = { transpileScene3DSource, sceneFactoryProbe, sceneControlFormsProbe };
