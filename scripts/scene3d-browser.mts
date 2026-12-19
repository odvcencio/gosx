// Scene3D browser tests use an isolated context even on the shared GPU lane.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

export const software = process.argv.includes("--software");

export async function openSceneBrowser({
  useSoftware = software,
  executablePath = process.env.GOSX_CHROME_BIN || process.env.CHROME_BIN || undefined,
} = {}) {
  const { chromium } = createRequire(import.meta.url)(process.env.GOSX_PLAYWRIGHT_CORE ||
    (process.env.SCENE3D_TOOLS_DIR ? path.join(process.env.SCENE3D_TOOLS_DIR, "node_modules/playwright-core") : "playwright-core"));
  const endpoint = process.env.SCENE3D_CDP || process.env.GPU_CHROME_ENDPOINT || (process.env.GPU_CHROME_STATE
    ? fs.readFileSync(path.join(process.env.GPU_CHROME_STATE, "endpoint"), "utf8").trim() : "");
  if (endpoint && useSoftware) throw new Error("Use --software with a new browser only");
  return endpoint ? chromium.connectOverCDP(endpoint) : chromium.launch({
    executablePath,
    args: useSoftware ? ["--enable-unsafe-webgpu", "--use-gl=angle", "--use-angle=swiftshader", "--use-webgpu-adapter=swiftshader",
      // Dawn and the compositor must share the same Vulkan backing for
      // presented canvas images on headless Linux.
      "--enable-unsafe-swiftshader", "--use-gpu-in-tests", "--enable-features=Vulkan,UseSkiaRenderer",
      "--use-vulkan=swiftshader"] : ["--enable-unsafe-webgpu"],
  });
}
