// rendererConstants evaluates WebGL shader constants from the renderer sources,
// for tests that check shader text. It returns a lookup by constant name.

const vm = require("node:vm");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

function rendererConstants(names: string[]): (name: string) => string {
  const source: string = readSceneRendererBackendSrc("webgl");
  const context = vm.createContext({});
  const loaded = new Set<string>();
  // Load a constant after every constant its text names, so the fragment
  // source's helper snippets resolve without hard-coding the list.
  function load(name: string): void {
    if (loaded.has(name)) return;
    loaded.add(name);
    const start = source.indexOf("const " + name + " = ");
    if (start < 0) throw new Error("no WebGL shader constant " + name);
    const valueStart = start + ("const " + name + " = ").length;
    const end = source[valueStart] === "["
      ? source.indexOf('].join("\\n");', valueStart) + '].join("\\n");'.length
      : source[valueStart] === "`"
        ? source.indexOf("`;", valueStart + 1) + 2
        : source.indexOf(";\n", valueStart) + 1;
    const text = source.slice(start, end);
    for (const ref of new Set(text.match(/\b(?:GLSL|SCENE)_[A-Z0-9_]+\b/g) || [])) {
      if (ref !== name && source.includes("const " + ref + " = ")) load(ref);
    }
    vm.runInContext(text, context);
  }
  for (const name of names) load(name);
  return (name: string): string => vm.runInContext(name, context);
}

const shared = module.exports = { rendererConstants };
export type Exports = typeof shared;
