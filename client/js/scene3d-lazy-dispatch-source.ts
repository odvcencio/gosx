// The WebGPU renderer's lazy-feature hooks span several files. A test that runs
// them reads them here, so splitting one again breaks nothing.
const fs = require("node:fs");
const path = require("node:path");
const { rendererBackendSources } = require("./scene3d-renderer-source-set.ts");

function readWebGPULazyDispatchSource(): string {
  return rendererBackendSources("webgpu")
    .filter((source: string) => source.includes("webgpu-lazy-feature-"))
    .map((source: string) => fs.readFileSync(path.join(__dirname, source), "utf8"))
    .join("\n");
}

const shared = module.exports = { readWebGPULazyDispatchSource };
export type Exports = typeof shared;
