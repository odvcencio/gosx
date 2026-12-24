// Validates every variant of the GPU-driven compute shaders with naga. naga
// does not parse the `enable subgroups;` directive yet (gfx-rs/wgpu#5555), so
// the test strips that one line; naga still resolves and type-checks every
// subgroup built-in. A browser device check lives in e2e.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as shaders from "../runtime/scene3d/gpu-driven-subgroups.mts";

function findNaga(): string | null {
  for (const bin of [join(os.homedir(), ".cargo", "bin", "naga"), "naga"]) {
    if (bin !== "naga" && !existsSync(bin)) continue;
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore" });
      return bin;
    } catch { /* try the next one */ }
  }
  return null;
}

test("every GPU-driven compute shader variant validates with naga", (t: any) => {
  const naga = findNaga();
  if (!naga) {
    assert.notEqual(process.env.GOSX_REQUIRE_NAGA, "1", "naga is required but missing");
    t.skip("naga CLI not installed");
    return;
  }
  const variants: Record<string, string> = {};
  for (const subgroups of [true, false]) {
    const kind = subgroups ? "subgroup" : "scalar";
    for (const lodCount of [1, 2, 3, 4]) {
      for (const useHiZ of [true, false]) {
        variants[`cull-${kind}-${lodCount}-${useHiZ}`] = shaders.generateCullLODIndirectWGSL({ subgroups, lodCount, useHiZ });
      }
    }
    variants[`radix-${kind}`] = shaders.generateRadixSortWGSL({ subgroups });
    variants[`cluster-${kind}`] = shaders.generateClusterLightTileWGSL({ subgroups });
  }
  if (shaders.generateDepthKeyWGSL) variants["depth-keys"] = shaders.generateDepthKeyWGSL();
  const dir = mkdtempSync(join(tmpdir(), "gosx-gpu-driven-wgsl-"));
  const failures: string[] = [];
  try {
    for (const [name, source] of Object.entries(variants)) {
      const file = join(dir, `${name}.wgsl`);
      writeFileSync(file, source.replace(/^enable subgroups;\n/, ""));
      try {
        execFileSync(naga, [file], { stdio: "pipe", encoding: "utf8" });
      } catch (error: any) {
        failures.push(`${name}: ${String(error.stderr || error.message).split("\n").slice(0, 4).join(" ")}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(failures, []);
});
