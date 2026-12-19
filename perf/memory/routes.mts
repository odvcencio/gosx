import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { parseArgs } from "node:util";
import { openSceneBrowser } from "../../scripts/scene3d-browser.mts";
import { measure } from "./measure.mts";
import { calibrate } from "./calibrate.mts";

// Use precisely the app bindings, backend and producer digests passed to
// gosx budget check. Never label a calibration run as a production report.
const { values } = parseArgs({ options: {
  docs: { type: "string" }, scaffold: { type: "string" }, backend: { type: "string" },
  output: { type: "string" }, software: { type: "boolean" }, calibrate: { type: "boolean" },
} });
const budget = JSON.parse(fs.readFileSync("perf/budgets/gosx.budget.json"));
const profile = JSON.parse(fs.readFileSync(budget.profile.file));
assert(values.output && [undefined, "webgl2", "webgpu"].includes(values.backend), "Set --output and optionally --backend");
const apps = [...new Set(budget.routes.map(route => route.app))].sort();
const artifacts = apps.map(app => {
  const url = new URL(values[app]);
  assert(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname), "Serve on loopback");
  const sha256 = process.env["GOSX_BUDGET_PRODUCER_SHA256_" + app.toUpperCase()];
  if (!values.calibrate) assert.match(sha256 || "", /^[a-f0-9]{64}$/, "Missing producer digest for " + app);
  return { app, sha256 };
});
const rows = [];
const report = {
  schema: values.calibrate ? "calibration" : "gosx.memory/v1",
  sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  profileSHA256: budget.profile.sha256, fixtureSHA256: budget.fixtures.sha256,
  toolchainSHA256: budget.toolchain.sha256,
  artifactSHA256: values.calibrate ? null : artifacts.length === 1 ? artifacts[0].sha256 : createHash("sha256").update(JSON.stringify(artifacts) + "\n").digest("hex"),
  rows,
};

function visit(url, scene, island) {
  return async (page, sample) => {
    // Proxy through the local runner so a remote CDP browser sees the same
    // loopback fixture. Do not include unrelated external resources.
    await page.route("**/*", async route => {
      if (new URL(route.request().url()).origin !== url.origin) return route.abort();
      const response = await route.fetch({ maxRedirects: 0 });
      await route.fulfill({ response });
    });
    const response = await page.goto(url.href, { waitUntil: "domcontentloaded" });
    assert(response.ok(), url.pathname + " returned " + response.status());
    await sample();
    if (scene) {
      await page.waitForFunction(renderer => window.__gosx_scene3d_debug?.listSurfaces()
        .some(s => s.ready && s.renderer === renderer), scene.endsWith("-webgpu") ? "webgpu" : "webgl");
    } else {
      await page.waitForLoadState("load");
      if (island) {
        const mount = page.locator("[data-gosx-island]").first();
        await mount.scrollIntoViewIfNeeded();
        await page.waitForSelector('[data-gosx-hydrate-state="hydrated"]', { state: "attached" });
      }
    }
    for (let i = 0; i < 6; i++) {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      await sample();
    }
  };
}

const browser = await openSceneBrowser();
try {
  for (const { app, routeTemplate, pageTypes, scenario } of budget.routes) {
    const url = new URL(routeTemplate, values[app]);
    const common = pageTypes.filter(name => budget.pageTypes[name].backend === "none");
    const scenes = pageTypes.filter(name => budget.pageTypes[name].backend !== "none" &&
      (!values.backend || budget.pageTypes[name].backend === values.backend));
    // A page can have both engine and renderer obligations. Sample the page
    // once per backend. The common row must cover every observed variant.
    const shared = [];
    if (!scenes.length && common.length) scenes.push(null);
    for (const scene of scenes) {
      const samples = [];
      for (let i = 0; i < 5; ++i) samples.push(await measure(browser, profile, scene || common[0], visit(url, scene, common.includes("island"))));
      if (values.calibrate) console.log(app, routeTemplate, scene || common[0], JSON.stringify(calibrate(samples)));
      if (scene) rows.push({ app, routeTemplate, pageType: scene, scenario, backend: budget.pageTypes[scene].backend, samples });
      shared.push(...samples);
    }
    for (const pageType of common) rows.push({ app, routeTemplate, pageType, scenario, backend: "none", samples: shared });
    if (!values.calibrate) console.log(app, routeTemplate, scenes.filter(Boolean).join(","));
    if (values.calibrate) fs.writeFileSync(values.output, JSON.stringify(report, null, 2) + "\n");
  }
} finally {
  await browser.close();
}
fs.writeFileSync(values.output, JSON.stringify(report, null, 2) + "\n");
