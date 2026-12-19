import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

function extractFunction(source: string, name: string, label: string) {
  const marker = `fn ${name}`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `${label}: missing ${marker}`);
  const brace = source.indexOf("{", start);
  assert.notEqual(brace, -1, `${label}: missing body for ${marker}`);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`${label}: unbalanced body for ${marker}`);
}

function normalize(source: string) {
  return source.replace(/\s+/g, " ").trim();
}

test("native lit WGSL relief functions match browser BRDF math", () => {
  const browserSource = fs.readFileSync(path.join(root, "client/runtime/scene3d/webgpu-brdf.ts"), "utf8");
  const template = browserSource.match(/const WGSL_BRDF\s*=\s*`([\s\S]*?)`;/);
  assert.ok(template, "browser webgpu-brdf.ts is missing WGSL_BRDF template");
  const browserWGSL = template[1];

  for (const filename of ["lit.wgsl", "lit-skinned.wgsl"]) {
    const label = `native ${filename}`;
    const native = fs.readFileSync(path.join(root, "render/bundle", filename), "utf8");
    for (const name of ["gosxParallax", "gosxReliefShadow"]) {
      assert.equal(
        normalize(extractFunction(native, name, label)),
        normalize(extractFunction(browserWGSL, name, "browser webgpu-brdf.ts")),
        `${label}: fn ${name} differs from browser BRDF`,
      );
    }
  }
});
