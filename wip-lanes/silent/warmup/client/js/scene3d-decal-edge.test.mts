import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const src = fs.readFileSync(new URL("../runtime/scene3d/decal-gl.ts", import.meta.url), "utf8");
const frag = src.split("const GLSL_DECAL_FRAG = \`")[1].split("\`;")[0];

test("WebGL decals reject clear neighbors before unprojection and handle a missing gradient", () => {
  assert.match(frag, /a >= 0\.999999 && b >= 0\.999999/);
  assert.match(frag, /worldAt\(next, b\) - p/);
  assert.match(frag, /p - worldAt\(prev, a\)/);
  assert.match(frag, /norm2 > 1e-16/);
  assert.ok(frag.indexOf("vec3 decalGradient") < frag.indexOf("void main()"));
});

test("the WebGL decal fragment shader compiles", (t: { after(fn: () => void): void; skip(reason: string): void }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-decal-"));
  const file = path.join(dir, "decal.frag");
  t.after(() => { fs.unlinkSync(file); fs.rmdirSync(dir); });
  fs.writeFileSync(file, frag);
  const r = spawnSync("glslangValidator", [file], { timeout: 10000, encoding: "utf8" });
  if ((r.error as { code?: string } | undefined)?.code === "ENOENT") return t.skip("glslangValidator unavailable");
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
