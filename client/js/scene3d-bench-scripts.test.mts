// These documented benchmarks load the code they measure by file and by chunk
// name, so moving that code can break them without any other test noticing.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

for (const [name, lastRow] of [["scene3d-crowd-partial", "partial"], ["scene3d-vessel-powered", "on"]] as const) {
  test(`${name}.bench.mts runs and prints a row for each case`, async () => {
    const script = fileURLToPath(new URL(`./${name}.bench.mts`, import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [script, "--sizes", "20", "--ticks", "1"]);
    assert.match(stdout, new RegExp(`\\n20 \\| ${lastRow} \\| \\d+ \\|`));
  });
}
