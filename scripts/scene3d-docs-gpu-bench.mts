#!/usr/bin/env node
// GPU bench for the hosted demos (/demos/beacon and /demos/deformable) against
// a running GPU Chrome. No synthetic frames: each demo runs for real, is
// warmed up, then window.__gpuBench (installed by ./scene3d-gpu-sample.mts via
// addInitScript) samples it.
//
//   GPU_CHROME_ENDPOINT=<cdp endpoint> \
//   GOSX_PLAYWRIGHT_CORE=<playwright-core index.mjs> \
//     node scripts/scene3d-docs-gpu-bench.mts
//
// Requires a demos server at http://127.0.0.1:43921 (override with
// DOCS_DEMO_BASE_URL). Both GPU_CHROME_ENDPOINT and GOSX_PLAYWRIGHT_CORE are
// required; this bench never falls back to a local/headless browser.
import { installGPUProbe } from './scene3d-gpu-sample.mts';

const endpoint = process.env.GPU_CHROME_ENDPOINT;
if (!endpoint) throw new Error('GPU_CHROME_ENDPOINT is required (a running GPU Chrome CDP endpoint)');
const playwrightCore = process.env.GOSX_PLAYWRIGHT_CORE;
if (!playwrightCore) throw new Error('GOSX_PLAYWRIGHT_CORE is required (path to playwright-core index.mjs)');

const { chromium } = await import(playwrightCore);

const BASE = (process.env.DOCS_DEMO_BASE_URL || 'http://127.0.0.1:43921').replace(/\/+$/, '');
const DEMOS = [
  { name: 'beacon', path: '/demos/beacon' },
  { name: 'deformable', path: '/demos/deformable' },
];
const WARM_MS = 5_000;
const SAMPLE_MS = 8_000;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function canvasStatus(page: any): Promise<any> {
  try {
    return await page.evaluate(() => {
      const canvases = Array.from(document.querySelectorAll('canvas')).map((c: any) => ({
        width: c.width,
        height: c.height,
        clientWidth: c.clientWidth,
        clientHeight: c.clientHeight,
        visible: !!(c.offsetWidth || c.offsetHeight || c.getClientRects().length),
        dataset: Object.fromEntries(Object.entries(c.dataset).map(([k, v]: any) => [k, String(v).slice(0, 120)])),
        ariaLabel: c.getAttribute('aria-label'),
        className: typeof c.className === 'string' ? c.className : undefined,
      }));
      return {
        url: location.href,
        title: document.title,
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
        hasGPU: 'gpu' in navigator,
        gpuBench: Object.keys((window as any).__gpuBench || {}),
        trainedOptimizer: !!document.querySelector('[data-gosx-deformable-optimizer="trained"]'),
        canvases,
      };
    });
  } catch (e: any) {
    return { error: `canvas status unavailable: ${e?.message || e}` };
  }
}

async function runDemo(browser: any, demo: { name: string; path: string }): Promise<boolean> {
  const errors: string[] = [];
  const warnings: string[] = [];
  let context: any = null;
  let page: any = null;
  try {
    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 1,
    });
    page = await context.newPage();
    page.on('pageerror', (e: any) => errors.push(`pageerror: ${e?.message || e}`));
    page.on('console', (m: any) => {
      if (m.type() === 'error') {
        errors.push(`console.error: ${String(m.text()).slice(0, 500)}`);
      } else if (m.type() === 'warning') {
        warnings.push(`console.warning: ${String(m.text()).slice(0, 500)}`);
      }
    });
    page.on('requestfailed', (r: any) => errors.push(`requestfailed: ${r.url()} ${r.failure()?.errorText || ''}`));

    // Probe must be installed before the demo page (and its WebGPU setup) loads.
    await page.addInitScript(installGPUProbe);
    await page.goto(BASE + demo.path, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.bringToFront();

    // Real demo running: a visible, sized canvas on a focused page with WebGPU.
    await page.waitForFunction(
      () => {
        const c = document.querySelector('canvas') as any;
        return !!c && c.width > 0 && c.height > 0 && c.clientWidth > 0 && c.clientHeight > 0
          && 'gpu' in navigator && document.visibilityState === 'visible';
      },
      null,
      { timeout: 60_000 },
    ).catch(async (e: any) => {
      throw new Error(`demo not running (no visible sized canvas / WebGPU / visible page): ${e?.message || e}; status=${JSON.stringify(await canvasStatus(page))}`);
    });

    if (demo.name === 'deformable') {
      await page.waitForSelector('[data-gosx-deformable-optimizer="trained"]', { timeout: 120_000 })
        .catch(async (e: any) => {
          throw new Error(`NeDO trained optimizer element never appeared: ${e?.message || e}; status=${JSON.stringify(await canvasStatus(page))}`);
        });
    }

    const canvas = page.locator('canvas').first();
    const canvasCount = await page.locator('canvas').count();
    if (!canvasCount) throw new Error(`no canvas on ${demo.path}; status=${JSON.stringify(await canvasStatus(page))}`);
    await canvas.scrollIntoViewIfNeeded().catch(() => undefined);
    await page.bringToFront();

    await wait(WARM_MS);

    const probeReady = await page.evaluate(() => {
      const b = (window as any).__gpuBench;
      return { present: !!b, type: typeof b, keys: b ? Object.keys(b) : [], startType: typeof b?.start, stopType: typeof b?.stop };
    }).catch((e: any) => ({ error: String(e?.message || e) }));
    if ((probeReady as any).error || !(probeReady as any).present || (probeReady as any).startType !== 'function' || (probeReady as any).stopType !== 'function') {
      throw new Error(`window.__gpuBench.start/stop not available after warm-up: ${JSON.stringify(probeReady)}; status=${JSON.stringify(await canvasStatus(page))}`);
    }

    await page.evaluate(() => (window as any).__gpuBench.start(false));
    await wait(SAMPLE_MS);
    const pacing = await page.evaluate(async () => await (window as any).__gpuBench.stop());
    console.log(`GPU_PACING ${demo.name} ${JSON.stringify(pacing)}`);

    await page.evaluate(() => (window as any).__gpuBench.start());
    await wait(SAMPLE_MS);
    const result = await page.evaluate(async () => await (window as any).__gpuBench.stop());

    const status = await canvasStatus(page);
    console.log(`GPU_RESULT ${demo.name} ${JSON.stringify(result)}`);
    console.log(`CANVAS_STATUS ${demo.name} ${JSON.stringify(status)}`);
    if (errors.length) console.log(`ERRORS ${demo.name} ${JSON.stringify(errors)}`);
    if (warnings.length) console.log(`WARNINGS ${demo.name} ${JSON.stringify(warnings)}`);
    const failureReasons: string[] = [];
    if (!pacing?.frames?.count) failureReasons.push('no pacing frames counted (!pacing?.frames?.count)');
    if (!pacing?.submits) failureReasons.push('no pacing submits (!pacing?.submits)');
    if (!result?.frames?.count) failureReasons.push('no frames counted (!result?.frames?.count)');
    if (!result?.submits) failureReasons.push('no submits (!result?.submits)');
    if (pacing?.errors?.length) failureReasons.push(`pacing probe errors: ${JSON.stringify(pacing.errors)}`);
    if (result?.errors?.length) failureReasons.push(`probe errors: ${JSON.stringify(result.errors)}`);
    if (errors.length) failureReasons.push(`page errors: ${JSON.stringify(errors)}`);
    if (demo.name === 'deformable' && !status?.trainedOptimizer) {
      failureReasons.push('NeDO optimizer not trained at end (!status.trainedOptimizer)');
    }
    if (result?.adapterInfo?.isFallbackAdapter === true || result?.isFallbackAdapter === true) {
      failureReasons.push(`fallback adapter: ${JSON.stringify(result?.adapterInfo ?? result?.isFallbackAdapter)}`);
    }
    if (failureReasons.length) {
      console.error(`FAIL ${demo.name}: ${failureReasons.join('; ')}`);
      return false;
    }
    return true;
  } catch (e: any) {
    const status = page ? await canvasStatus(page) : { error: 'no page' };
    console.error(`FAIL ${demo.name}: ${e?.message || e}`);
    console.log(`CANVAS_STATUS ${demo.name} ${JSON.stringify(status)}`);
    console.log(`ERRORS ${demo.name} ${JSON.stringify(errors)}`);
    if (warnings.length) console.log(`WARNINGS ${demo.name} ${JSON.stringify(warnings)}`);
    return false;
  } finally {
    if (page) await page.close().catch(() => undefined);
    if (context) await context.close().catch(() => undefined);
  }
}

let browser: any = null;
let failures = 0;
try {
  browser = await chromium.connectOverCDP(endpoint);
  for (const demo of DEMOS) {
    const ok = await runDemo(browser, demo);
    if (!ok) failures++;
  }
} catch (e: any) {
  console.error(`FAIL: ${e?.message || e}`);
  failures = DEMOS.length;
} finally {
  if (browser) await browser.close().catch(() => undefined);
}
if (failures) process.exit(1);
