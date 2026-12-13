// Guard tests for the --share argument of the crowd benchmarks.
//
// runScenario picks round(count * share) distinct changed slots out of a
// population of count. A share above one asks for more distinct slots than
// exist, so the pick loop never terminates and the benchmark hangs without
// printing a result. Both CLIs must refuse that up front; a share of zero
// stays valid and produces zero changed slots.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..", "..");
const benches = ["scene3d-crowd-partial.bench.mts", "scene3d-vessel-powered.bench.mts"];

for (const bench of benches) {
  test(bench + " rejects a --share above one instead of looping forever", () => {
    const result = spawnSync(process.execPath, [path.join(__dirname, bench), "--sizes", "100", "--share", "2"], {
      cwd: root,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(result.status, 1, `expected prompt rejection, got status ${result.status}: ${result.stdout} ${result.stderr}`);
    assert.match(result.stderr, /--share must be a finite number between 0 and 1/);
  });

  test(bench + " allows a zero --share with zero changed slots", () => {
    const source = fs.readFileSync(path.join(__dirname, bench), "utf8");
    // The validator bounds share to [0, 1] (zero included) before any run.
    assert.match(source, /share < 0 \|\| share > 1/);
    // Zero changed slots must not be clamped up to one, and the empty
    // partial frame must be skipped rather than sent to the motion bridge.
    assert.match(source, /const changeCount = Math\.round\(count \* share\);/);
    assert.equal(source.includes("Math.max(1, Math.round(count * share))"), false);
    assert.match(source, /slots\.length \? partialFrame/);
  });
}
