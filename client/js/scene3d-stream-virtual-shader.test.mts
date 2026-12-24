import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { virtualTextureWGSL } from "../runtime/scene3d/virtual-texture.ts";
import { execFileSync } from "node:child_process";

function findNagaBin() {
  const candidates = [process.env.NAGA_BIN, path.join(os.homedir(), ".cargo", "bin", "naga"), "naga"].filter(Boolean);
  for (const bin of candidates) {
    try {
      execFileSync(bin!, ["--version"], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      return bin;
    } catch (_) {}
  }
  return null;
}

test("virtual texture shader validates with Naga using its concrete bindings", (t: { skip(reason: string): void }) => {
  const nagaBin = findNagaBin();
  if (!nagaBin) {
    if (process.env.GOSX_REQUIRE_NAGA === "1") assert.fail("GOSX_REQUIRE_NAGA=1 set but naga binary was not found");
    t.skip("naga CLI not installed");
    return;
  }

  const shader = virtualTextureWGSL;
  assert.equal(typeof shader, "string");
  const source = `${shader}
@group(0) @binding(0) var pageTable: texture_2d<u32>;
@group(0) @binding(1) var tiles: texture_2d_array<f32>;
@group(0) @binding(2) var tileSampler: sampler;
@group(0) @binding(3) var<storage, read_write> vtResult: array<vec4f>;

@compute @workgroup_size(1)
fn validateVirtualTexture() {
  let feedback = virtualTextureFeedbackId(0u, vec2u(0u, 0u));
  vtResult[0] = virtualTextureSample(pageTable, tiles, tileSampler, vec2f(0.5), feedback & 255u);
}
`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-vt-wgsl-naga-"));
  try {
    const wgslPath = path.join(tmpDir, "virtual-texture.wgsl");
    fs.writeFileSync(wgslPath, source, "utf8");
    try {
      execFileSync(nagaBin, [wgslPath], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    } catch (err) {
      assert.fail(`Naga rejected virtualTextureWGSL: ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
