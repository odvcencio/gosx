// Browser proof for the running example; this file is never served to the app.
// SCENE3D_TOOLS_DIR=/path/containing/node_modules SCENE3D_BROWSER=/path/to/chrome \
//   node examples/turbofan/verify.mts http://127.0.0.1:8080
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JSHandle, Page, Request } from 'playwright';

// What the scene runtime hangs on the element of a scene.
interface SceneObject {
  visible?: boolean; color: string; metalness?: number; roughness?: number; normalMap?: string; roughnessMap?: string;
  vertices?: { count: number; indices?: ArrayLike<number>; positions?: ArrayLike<number> };
}
interface SceneMount extends HTMLElement {
  __gosxScene3DState: { objects: Map<string, SceneObject>; groups: { id: string; spinX: number; rotationX: number; _spinProgramInvalidated?: boolean }[] };
  __gosxScene3DHandle: { getCamera(): { x: number; y: number; z: number }; getAnimationClock(): { timeSeconds: number; paused: boolean } };
}
declare const window: Window & { __gosx_scene3d_hierarchy_api: { matrices(state: object, timeSeconds: number): Map<string, Iterable<number>> } };

// The operating point that the Go solver writes to data-cycle-state: the fields that this proof reads.
interface GasState { temperatureK: number; pressurePa: number }
interface Nozzle { exit: GasState; areaM2: number; criticalNPR: number }
interface CycleState {
  valid: boolean; mode: string;
  result: {
    inputs: { altitudeM: number; mach: number; turbineInletK: number }; burner: GasState; coreNozzle: Nozzle; bypassNozzle: Nozzle;
    fuelFlowKGS: number; netThrustN: number; fanPowerW: number; maxRelativeResidual: number;
  };
  matched: {
    command: { fuelFlowKGS: number }; mapPoints: { name: string; extended: boolean }[]; matchResidual: number;
    n1RPM: number; n2RPM: number; hptOutlet: GasState;
  };
}
interface CalibrationReport { checks: { mode: string; predictedThrustN: number }[] }
interface PublicReport {
  MatchedMeasuredPoints: number; ReferenceDataSHA256: string;
  Comparisons: { ID: string; Status: string; Prediction: number; Command: { fuelFlowKGS: number } }[];
}
interface Report {
  browser: string; environment: string; sourceSHA256: Record<string, string>; checks: { name: string; observed: unknown }[]; errors: string[];
  frameworkRevision?: string; buildManifestSHA256?: string;
  cycleEngine?: { bytes: number; sha256: string; brotliBytes: number; gzipBytes: number; response?: { status: number; encoding: string; contentType: string } };
  frameworkTelemetryRequests?: { url: string; method: string; bytes: number }[];
  result?: 'pass' | 'fail'; failure?: string;
}

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { chromium }: typeof import('playwright') = process.env.SCENE3D_TOOLS_DIR
  ? require(path.join(process.env.SCENE3D_TOOLS_DIR, 'node_modules/playwright'))
  : require('playwright');
const base = process.argv[2] || 'http://127.0.0.1:8080';
const output = process.env.TURBOFAN_EVIDENCE_DIR || path.join(root, 'evidence');
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.SCENE3D_BROWSER || undefined,
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist'],
});
const report: Report = { browser: browser.version(), environment: 'Linux headless Chromium / software rendering', sourceSHA256: {}, checks: [], errors: [] };
report.frameworkRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
for (const file of ['main.go', 'main_test.go', 'gosx.config.json', 'verify.mts', 'app/program.go', 'app/materials.go', 'materials/main.go', 'public/materials/studio-v1.png', 'public/materials/brushed-normal-v1.png', 'public/materials/brushed-roughness-v1.png', 'cycle/visual.go', 'cycle/visual_test.go', 'app/page.server.go', 'app/page.gsx', 'public/turbofan.css', 'cycle/model.go', 'cycle/model_test.go', 'cycle/view.go', 'cycle/gas.go', 'cycle/maps.go', 'cycle/low_speed.go', 'cycle/visual.go', 'cycle/matched.go', 'cycle/matcher.go', 'cycle/mapped_view.go', 'cycle/matched_test.go', 'cycle/data/maps.json', 'cycle/data/air.json', 'cycle/data/air-species.yaml', 'cycle/data/jt9d_icao.json', 'cycle/data/profile.json', 'calibration/main.go', 'calibration/import_sources.py', 'calibration/report.json', 'browser/main.go', 'browser/render.go', 'browser/engineering.go', 'cycle/engineering.go', 'cycle/engineering_view.go', 'cycle/engineering_test.go', 'cycle/sweep.go', 'cycle/public_validation.go', 'cycle/public_validation_view.go', 'cycle/public_validation_test.go', 'cycle/data/public_validation.json', 'calibration/public-validation.json', '../../scene/geom/lathe.go']) {
  report.sourceSHA256[file] = createHash('sha256').update(await readFile(path.join(root, file))).digest('hex');
}
const manifestBytes = await readFile(path.join(root, 'dist/build.json'));
report.buildManifestSHA256 = createHash('sha256').update(manifestBytes).digest('hex');
const engineFile: string = JSON.parse(manifestBytes).goWASM.cycle.file;
const enginePath = path.join(root, 'dist/assets/go-wasm', engineFile);
const engineURL = `${base}/gosx/assets/go-wasm/${engineFile}`;
const engineWASM = await readFile(enginePath);
report.cycleEngine = {
  bytes: engineWASM.length, sha256: createHash('sha256').update(engineWASM).digest('hex'),
  brotliBytes: (await readFile(enginePath + '.br')).length,
  gzipBytes: (await readFile(enginePath + '.gz')).length,
};
const mount = '[data-gosx-scene3d="true"]';
const context = await browser.newContext({ viewport: { width: 1440, height: 1080 }, deviceScaleFactor: 1 });
context.on('page', page => {
  page.on('pageerror', error => report.errors.push(error.message));
  page.on('response', response => {
    if (response.status() >= 400 && !response.url().endsWith('/favicon.ico')) report.errors.push(`${response.status()} ${response.url()}`);
    if (response.url() === engineURL && !report.cycleEngine!.response) {
      report.cycleEngine!.response = { status: response.status(), encoding: response.headers()['content-encoding'], contentType: response.headers()['content-type'] };
    }
  });
});
const page = await context.newPage();
async function ready(target = page) {
  await target.waitForFunction(selector => document.querySelector(selector)?.getAttribute('data-gosx-scene3d-mounted') === 'true', mount);
  await target.evaluate(() => document.fonts.ready);
  await target.waitForFunction(() => document.querySelector<HTMLButtonElement>('.segmented button')?.disabled === false);
  await target.waitForFunction(() => document.querySelector('#cycle-workbench')?.getAttribute('data-cycle-ready') === 'true');
  await rendered(target);
}
async function rendered(target = page) {
  await target.waitForFunction(() => {
    const viewer = document.querySelector('.viewer');
    const point = JSON.parse(document.querySelector('#cycle-workbench')?.getAttribute('data-cycle-state') || 'null');
    const visual = JSON.parse(viewer?.getAttribute('data-render-applied') || 'null');
    return !viewer?.hasAttribute('data-render-error') && visual && point && visual.thermalTint === (document.querySelector('[data-thermal-toggle]')?.getAttribute('aria-pressed') === 'true') && visual.color === document.querySelector<SceneMount>('[data-gosx-scene3d]')?.__gosxScene3DState?.objects.get('combustor-liner')?.color && visual.mode === point.mode && visual.valid === point.valid && (!point.valid || Math.abs(visual.temperatureK - point.result.burner.temperatureK) < 1e-6);
  });
}
async function visit(query = '', target = page) {
  await target.goto(`${base}/${query}`, { waitUntil: 'networkidle' });
  await ready(target);
}
async function sceneSummary(target = page) {
  return target.locator(mount).evaluate((element: SceneMount) => {
    const state = element.__gosxScene3DState;
    return {
      backend: element.getAttribute('data-gosx-scene3d-renderer'),
      clock: Number(element.getAttribute('data-gosx-scene3d-animation-clock')),
      reducedMotion: element.getAttribute('data-gosx-scene3d-reduced-motion'),
      camera: element.__gosxScene3DHandle.getCamera(),
      objects: state.objects.size,
      visibleObjects: [...state.objects.values()].filter(o => o.visible !== false).length,
      animation: element.__gosxScene3DHandle.getAnimationClock(),
      groups: state.groups.map(g => ({ id: g.id, spinX: g.spinX, rotationX: g.rotationX, matrix: [...window.__gosx_scene3d_hierarchy_api.matrices(state, element.__gosxScene3DHandle.getAnimationClock().timeSeconds).get(g.id)!] })),
      combustorColor: state.objects.get('combustor-liner')!.color,
      fanVertices: state.objects.get('fan')?.vertices?.count,
      triangles: [...state.objects.values()].reduce((sum, o) => sum + (o.vertices?.indices?.length || o.vertices?.positions?.length! / 3 || 0) / 3, 0),
      renderTruth: JSON.parse(element.getAttribute('data-gosx-scene3d-render-backend-truth') || '{}'),
    };
  });
}
async function fit(target: Page, label: string) {
  const bounds = await target.evaluate(() => ({
    width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
    regions: [...document.querySelectorAll('.viewer-heading,.scene-area,.viewer-controls,.viewer-footnote,.workbench,.workbench-grid')].map(e => {
      const b = e.getBoundingClientRect(); return { name: e.className, x: b.x, width: b.width, height: b.height };
    }),
  }));
  assert(bounds.scrollWidth <= bounds.width, `${label}: horizontal overflow`);
  for (const region of bounds.regions) assert(region.x >= 0 && region.x + region.width <= bounds.width + 1 && region.height > 0, `${label}: clipped ${region.name}`);
  report.checks.push({ name: `${label} fit`, observed: bounds });
}
async function click(name: string) {
  await page.getByRole('button', { name, exact: true }).click();
  await ready();
}
try {
  await visit('?backend=webgl');
  assert.equal(report.cycleEngine.response!.encoding, 'br', 'the numerical engine must ship compressed');
  assert.match(report.cycleEngine.response!.contentType, /application\/wasm/);
  const gzipEngine = await page.request.get(engineURL, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(gzipEngine.headers()['content-encoding'], 'gzip');
  assert.equal(createHash('sha256').update(await gzipEngine.body()).digest('hex'), report.cycleEngine.sha256, 'compressed module must decode to the exact built engine');
  report.checks.push({ name: 'compressed Go/WASM delivery', observed: report.cycleEngine });
  const initial = await sceneSummary();
  assert.equal(initial.backend, 'webgl');
  assert.equal(initial.objects, 88);
  assert.equal(initial.visibleObjects, 78);
  assert(initial.fanVertices! > 1000, 'custom fan vertices must reach the renderer');
  assert.equal(initial.groups.length, 2);
  await fit(page, 'desktop');
  const before = await page.locator('canvas').screenshot({ path: path.join(output, 'motion-before.png') });
  await page.waitForTimeout(700);
  const after = await page.locator('canvas').screenshot({ path: path.join(output, 'motion-after.png') });
  assert(!before.equals(after), 'running rotor must change visible pixels');
  assert((await sceneSummary()).clock > initial.clock, 'scene clock must advance');
  report.checks.push({ name: 'visible rotor animation', observed: initial });
  await page.screenshot({ path: path.join(root, 'preview.png'), fullPage: true });

  const canvas = (await page.locator('canvas').elementHandle())!;
  // Inside a page function `document` is the page's own document, not this handle.
  const document = await page.evaluateHandle(() => window.document) as JSHandle<Document> as JSHandle<Document> & Document;
  const requests: string[] = [];
  const collect = (r: Request) => {
    if (!['document','fetch','xhr'].includes(r.resourceType())) return;
    const u = new URL(r.url());
    // Keep framework observability visible without classifying it as a
    // numerical application-data request.
    if (u.origin === new URL(base).origin && u.pathname === '/_gosx/client-events' && r.method() === 'POST') {
      report.frameworkTelemetryRequests ??= [];
      report.frameworkTelemetryRequests.push({url:r.url(),method:'POST',bytes:Buffer.byteLength(r.postData() || '')});
    } else requests.push(r.url());
  };
  page.on('request', collect);
  const cycleState = (): Promise<CycleState> => page.locator('#cycle-workbench').evaluate(e => JSON.parse(e.getAttribute('data-cycle-state')!));
  const baselineCycle = await cycleState();
  assert.equal(baselineCycle.valid, true);
  // Native Go results cross-check the actual standard-Go WASM execution.
  // The separate analytical benchmark establishes equation correctness.
  assert(Math.abs(baselineCycle.result.netThrustN - 99481.050149483) < 1e-6);
  assert(Math.abs(baselineCycle.result.fuelFlowKGS - .746732036) < 1e-9);
  const temperaturePath = await page.locator('[data-cycle-plot]').getAttribute('d');
  const t4 = page.locator('[name=turbineInletK]');
  await t4.focus();
  await t4.press('End');
  const hotCycle = await cycleState();
  assert.equal(hotCycle.result.inputs.turbineInletK, 1800, 'keyboard input must run the solver');
  assert(hotCycle.result.netThrustN > baselineCycle.result.netThrustN);
  assert(hotCycle.result.fuelFlowKGS > baselineCycle.result.fuelFlowKGS);
  assert.notEqual(await page.locator('[data-cycle-plot]').getAttribute('d'), temperaturePath);
  await click('Cruise');
  const cruiseCycle = await cycleState();
  assert.equal(cruiseCycle.result.inputs.altitudeM, 11000);
  assert.equal(cruiseCycle.result.inputs.mach, .78);
  assert.equal(cruiseCycle.result.inputs.turbineInletK, 1800, 'flight preset must preserve component design');
  assert(cruiseCycle.result.maxRelativeResidual < 1e-12);
  const [download] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('button', { name: /Export point/ }).click(),
  ]);
  const csv = await readFile(await download.path(), 'utf8');
  assert(csv.includes('fuel LHV,43000000,J/kg'));
  assert(csv.includes('altitude,11000,m'));
  assert(csv.includes('core pressure thrust'));
  assert(csv.includes('9 · Core nozzle (static)'));
  const csvNumber = (name: string) => Number(csv.split('\n').find(line => line.startsWith(name + ','))!.split(',')[1]);
  assert(Math.abs(csvNumber('net thrust') - cruiseCycle.result.netThrustN) < 1e-8, 'export must contain the currently selected point');
  assert(Math.abs(csvNumber('fuel flow') - cruiseCycle.result.fuelFlowKGS) < 1e-10);
  await download.saveAs(path.join(output, 'cycle-cruise.csv'));
  await click('Reset all');
  const inputTimings: number[] = [];
  async function setRange(name: string, value: number) {
    const elapsed = await page.locator(`[name=${name}]`).evaluate((e: HTMLInputElement, value) => {
      const start = performance.now();
      e.value = String(value);
      e.dispatchEvent(new Event('input', { bubbles: true }));
      return performance.now() - start;
    }, value);
    inputTimings.push(elapsed);
  }
  await setRange('fanPressureRatio', 1.8);
  await setRange('bypassRatio', 12);
  await setRange('turbineInletK', 1000);
  assert.equal((await cycleState()).valid, false);
  assert.equal(await page.locator('[data-cycle-output=net-thrust]').textContent(), '—');
  assert.equal(await page.locator('[data-cycle-plot]').getAttribute('d'), '');
  assert(await page.getByRole('button', { name: /Export point/ }).isDisabled());
  assert.match((await page.locator('[data-cycle-output=status]').textContent())!, /Infeasible point/);
  await page.locator('#cycle-workbench').screenshot({ path: path.join(output, 'cycle-infeasible.png') });
  await click('Reset all');
  assert.equal((await cycleState()).valid, true, 'reset must recover from an infeasible point');
  assert.deepEqual((await cycleState()).result, baselineCycle.result);
  assert(await canvas.evaluate(element => element === document.querySelector('canvas')), 'cycle inputs must preserve the mounted scene');
  assert(await document.evaluate(element => element === window.document), 'cycle inputs must preserve the document');
  assert.deepEqual(requests, [], 'cycle controls and CSV export must not navigate or fetch application data');
  await page.locator('#cycle-workbench').screenshot({ path: path.join(root, 'cycle-preview.png') });
  report.checks.push({ name: 'local thermodynamic cycle and export', observed: {
    baseline: baselineCycle.result, hot: hotCycle.result, cruise: cruiseCycle.result,
    inputHandlerMs: inputTimings, csv: 'cycle-cruise.csv; assumptions and station results present',
    invalidPoint: 'cleared results, empty plot and disabled export; reset restores the exact default',
    requests: 0, documentAndCanvas: 'preserved',
  } });

  await click('JT9D maps');
  const ratedMap = await cycleState();
  assert.equal(ratedMap.mode, 'mapped');
  assert(ratedMap.valid);
  assert(Math.abs(ratedMap.result.netThrustN - 213500) < .01);
  assert.equal(ratedMap.matched.mapPoints.length, 5);
  assert(ratedMap.matched.matchResidual < 1e-8);
  assert(await page.locator('[name=altitudeM]').isDisabled(), 'ground calibration must lock flight conditions');
  const areas = [ratedMap.result.coreNozzle.areaM2, ratedMap.result.bypassNozzle.areaM2];
  const ratedDot = await page.locator('[data-map-dot=Fan]').getAttribute('cx');
  const nativeCalibration: CalibrationReport = JSON.parse(await readFile(path.join(root, 'calibration/report.json'), 'utf8'));
  const mappedHandlerMs = await page.locator('[name=fuelFlowKGS]').evaluate((e: HTMLInputElement) => {
    const start = performance.now();
    e.value = '1.5'; e.dispatchEvent(new Event('input', { bubbles: true }));
    return performance.now() - start;
  });
  assert((await cycleState()).valid, 'fuel slider must solve the mapped operating point');
  await click('Climbout 85%');
  const climboutMap = await cycleState();
  const nativeClimbout = nativeCalibration.checks.find(c => c.mode === 'climbout')!;
  assert.equal(climboutMap.matched.command.fuelFlowKGS, 1.678);
  assert(Math.abs(climboutMap.result.netThrustN - nativeClimbout.predictedThrustN) < .01, 'WASM must reproduce the native unfitted check');
  assert.notEqual(await page.locator('[data-map-dot=Fan]').getAttribute('cx'), ratedDot, 'operating point must move on the real map');
  assert.equal(await page.locator('[data-map-dot=HPC]').getAttribute('visibility'), 'visible');
  const [mappedDownload] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Export point/ }).click()]);
  const mappedCSV = await readFile(await mappedDownload.path(), 'utf8');
  assert(mappedCSV.includes('ICAO 1PW026'));
  assert(mappedCSV.includes('fixed core area'));
  assert(mappedCSV.includes('model N1'));
  const mappedCSVThrust = Number(mappedCSV.split('\n').find(s => s.startsWith('net thrust,'))!.split(',')[1]);
  assert(Math.abs(mappedCSVThrust - climboutMap.result.netThrustN) < 1e-7);
  await mappedDownload.saveAs(path.join(output, 'mapped-climbout.csv'));
  await page.locator('#cycle-workbench').screenshot({ path: path.join(root, 'mapped-preview.png') });
  await click('Approach 30%');
  const approachMap = await cycleState();
  assert(approachMap.valid);
  assert(Math.abs(approachMap.result.netThrustN - 64050) < .02);
  assert.deepEqual([approachMap.result.coreNozzle.areaM2, approachMap.result.bypassNozzle.areaM2], areas, 'mapped controls must keep fixed geometry');
  await click('Idle 7%');
  const idleMap = await cycleState();
  assert(idleMap.valid);
  assert(Math.abs(idleMap.result.netThrustN - 14945) < .01);
  assert(Math.abs(idleMap.result.netThrustN - nativeCalibration.checks.find(c => c.mode === 'idle')!.predictedThrustN) < .01);
  assert.deepEqual(idleMap.matched.mapPoints.filter(p => p.extended).map(p => p.name), ['Fan', 'LPT']);
  assert.equal(await page.locator('[data-map-dot=Fan]').getAttribute('visibility'), 'visible');
  assert.equal(await page.locator('.component-map').count(), 5);
  assert.match((await page.locator('[data-cycle-output=map-region]').textContent())!, /Modeled extension: Fan, LPT/);
  assert(await page.locator('.map-extension-lines path').count() > 0);
  assert(!(await page.getByRole('button', { name: /Export point/ }).isDisabled()));
  const [idleDownload] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Export point/ }).click()]);
  const idleCSV = await readFile(await idleDownload.path(), 'utf8');
  assert(idleCSV.includes('takeoff, approach and idle'));
  assert(idleCSV.includes('modeled extension'));
  assert(Math.abs(Number(idleCSV.split('\n').find(s => s.startsWith('net thrust,'))!.split(',')[1]) - 14945) < .01);
  await idleDownload.saveAs(path.join(output, 'mapped-idle.csv'));
  await click('Takeoff 100%');
  assert((await cycleState()).valid);
  assert(await canvas.evaluate(element => element === document.querySelector('canvas')));
  assert(await document.evaluate(element => element === window.document));
  assert.deepEqual(requests, [], 'model switching, matching and mapped CSV export must stay local');
  report.checks.push({ name: 'five-map JT9D ground profile', observed: {
    rated: ratedMap.matched, climbout: climboutMap.matched, approach: approachMap.matched,
    idle: idleMap.matched,
    fixedAreasM2: areas, mappedSliderHandlerMs: mappedHandlerMs, nativeWASMAgreement: 'within 0.01 N at the unfitted climbout point',
    csv: 'mapped-climbout.csv; model identity, fixed areas and current numerical results present', requests: 0,
  } });

  await rendered();
  await click('Pause rotation');
  await page.locator('[data-thermal-toggle]').click();
  await rendered();
  const renderedTakeoff = await sceneSummary();
  const takeoffCanvas = await page.locator('canvas').screenshot();
  await page.locator('.viewer').screenshot({ path: path.join(root, 'takeoff-render-preview.png') });
  const fanBuffers = await page.locator(mount).evaluateHandle((e: SceneMount) => e.__gosxScene3DState.objects.get('fan')!.vertices);
  await page.locator('[data-render-lto=idle]').click();
  await rendered();
  const renderedIdle = await sceneSummary();
  assert.equal(renderedIdle.animation.paused, true, 'fuel must preserve pause');
  assert.equal(renderedIdle.animation.timeSeconds, renderedTakeoff.animation.timeSeconds);
  assert.equal(await page.locator('[name=fuelFlowKGS]').inputValue(), await page.locator('[data-render-fuel]').inputValue());
  assert.equal(renderedIdle.combustorColor, '#608bac');
  assert.notEqual(renderedIdle.combustorColor, renderedTakeoff.combustorColor);
  const delta = (a: number, b: number) => Math.atan2(Math.sin(b-a), Math.cos(b-a));
  const phase = (g: { matrix: number[] }) => Math.atan2(g.matrix[6], g.matrix[5]);
  for (let i = 0; i < 2; i++) {
    const rpm = i === 0 ? idleMap.matched.n1RPM : idleMap.matched.n2RPM;
    assert(Math.abs(renderedIdle.groups[i].spinX - rpm * 2*Math.PI/60/800) < 1e-10, 'renderer spin must come from solved RPM');
    assert(Math.abs(delta(phase(renderedTakeoff.groups[i]), phase(renderedIdle.groups[i]))) < .002, 'speed update must retain the current rendered pose');
  }
  assert(await fanBuffers.evaluate(vertices => vertices === document.querySelector<SceneMount>('[data-gosx-scene3d]')!.__gosxScene3DState.objects.get('fan')!.vertices), 'solver updates must retain geometry buffers');
  const idleCanvas = await page.locator('canvas').screenshot();
  assert(!takeoffCanvas.equals(idleCanvas), 'gas-temperature change must alter visible pixels while rotors are paused');
  await page.locator('.viewer').screenshot({ path: path.join(root, 'idle-render-preview.png') });
  await page.locator('[data-thermal-toggle]').click();
  await rendered();
  assert.equal((await sceneSummary()).combustorColor,'#8b8172');
  await click('Resume rotation');
  const spinningIdleA = await sceneSummary();
  await page.waitForTimeout(600);
  const spinningIdleB = await sceneSummary();
  const dt = spinningIdleB.animation.timeSeconds - spinningIdleA.animation.timeSeconds;
  assert(dt > .1);
  for (let i = 0; i < 2; i++) assert(Math.abs(delta(phase(spinningIdleA.groups[i]), phase(spinningIdleB.groups[i])) - spinningIdleA.groups[i].spinX*dt) < .002, 'rendered rotor matrix must advance at the solved speed');
  await page.locator('[data-render-fuel]').evaluate((e: HTMLInputElement) => {
    for (const value of ['1.2','0.6593','0.2054','0.4']) { e.value=value; e.dispatchEvent(new Event('input', {bubbles:true})); } });
  await rendered();
  assert(Math.abs((await cycleState()).matched.command.fuelFlowKGS-.4) < 1e-10, 'viewer slider must drive the solver');
  const intermediateMap = await cycleState();
  assert(intermediateMap.valid && intermediateMap.matched.matchResidual < 1e-9);
  assert.deepEqual(requests, [], 'render coupling must not request data or replace the document');
  report.checks.push({ name:'solver-driven rendered spools and gas-temperature tint', observed:{takeoff:renderedTakeoff,idle:renderedIdle,idleMotion:{before:spinningIdleA,after:spinningIdleB,elapsedSeconds:dt},intermediate:intermediateMap.matched,displaySpeedReduction:800,pausedPoseToleranceRadians:.002,requests:0,geometryBuffersRetained:true,captures:['takeoff-render-preview.png','idle-render-preview.png']} });

  const eng = (key: string) => page.locator(`[data-eng-key="${key}"]`).first();
  const engineeringPoint = await cycleState();
  assert.equal(await page.locator('.engineering-tables details').count(), 8);
  assert(Math.abs(Number(await eng('fuel/heat-to-gas.W').textContent()) - engineeringPoint.result.fuelFlowKGS*43*.99) < .0006);
  assert(Math.abs(Number(await eng('power/lp-torque.Nm').textContent()) - engineeringPoint.result.fanPowerW/(engineeringPoint.matched.n1RPM*2*Math.PI/60)/1000) < .0006);
  assert(Math.abs(Number(await eng('station/45a/temperature.K').textContent()) - engineeringPoint.matched.hptOutlet.temperatureK) < .006);
  assert(Math.abs(Number(await eng('nozzle/core/density.kg_m3').textContent()) - engineeringPoint.result.coreNozzle.exit.pressurePa/(287.05*engineeringPoint.result.coreNozzle.exit.temperatureK)) < .00006);
  assert(Math.abs(Number(await eng('nozzle/core/critical-npr.1').textContent()) - engineeringPoint.result.coreNozzle.criticalNPR) < .00006);
  assert.equal(await eng('component/Fan/region').textContent(), 'modeled extension');
  assert.match((await eng('sensitivity/bracket').textContent())!, /Model secant/);
  const tsPath = (await eng('plot/ts-path').getAttribute('d'))!;
  assert(tsPath.startsWith('M') && !tsPath.includes('NaN'));
  const sweepX = Number(await page.locator('[data-sweep-marker=thrust]').getAttribute('cx'));
  assert(Math.abs(sweepX-(48+400*(engineeringPoint.result.fuelFlowKGS-.2054)/(2.055-.2054))) < .006);
  await page.locator('[data-engineering-collapse]').click();
  assert.equal(await page.locator('.engineering-tables details[open]').count(), 0);
  await page.locator('[data-engineering-expand]').click();
  assert.equal(await page.locator('.engineering-tables details[open]').count(), 8);
  const [engineeringDownload] = await Promise.all([page.waitForEvent('download'),page.locator('[data-engineering-export]').click()]);
  const engineeringCSV = await readFile(await engineeringDownload.path(),'utf8');
  const torqueCSV = Number(engineeringCSV.split('\n').find(line=>line.startsWith('power/lp-torque,'))!.split(',')[1]);
  assert(Math.abs(torqueCSV-engineeringPoint.result.fanPowerW/(engineeringPoint.matched.n1RPM*2*Math.PI/60)) < 1e-7);
  assert(engineeringCSV.includes('station/45a/temperature'));
  assert(engineeringCSV.includes('residual/2/absolute'));
  assert(!engineeringCSV.includes('plot/'));
  await engineeringDownload.saveAs(path.join(output,'engineering-point.csv'));
  const [sweepDownload] = await Promise.all([page.waitForEvent('download'),page.locator('[data-engineering-sweep-export]').click()]);
  const sweepCSV = await readFile(await sweepDownload.path(),'utf8');
  const sweepRows = sweepCSV.trim().split('\n');
  assert.equal(sweepRows.length,83);
  assert(Math.abs(Number(sweepRows.at(-1)!.split(',')[1])-213500) < .01);
  assert(sweepCSV.includes('not test observations'));
  await sweepDownload.saveAs(path.join(output,'engineering-sweep.csv'));
  await page.locator('#engineering-overview').screenshot({path:path.join(root,'engineering-preview.png')});
  await page.locator('#component-diagnostics').screenshot({path:path.join(root,'engineering-components-preview.png')});
  assert(await canvas.evaluate(element=>element===document.querySelector('canvas')));
  assert.deepEqual(requests,[]);
  report.checks.push({name:'live engineering inspector and raw exports',observed:{point:engineeringPoint.matched,tables:8,tsPath,torqueNm:torqueCSV,sweepRows:81,requests:0,captures:['engineering-preview.png','engineering-components-preview.png']}});

  const publicReport: PublicReport = JSON.parse(await readFile(path.join(root,'calibration/public-validation.json'),'utf8'));
  assert.equal(publicReport.MatchedMeasuredPoints,0);
  assert.equal(await page.locator('[data-public-limit]').count(),4);
  assert.equal(await page.locator('[data-public-comparison]').count(),18);
  await page.locator('[data-render-lto=takeoff]').click();
  await rendered();
  const publicTakeoff = await cycleState();
  assert.match((await eng('public/status').textContent())!,/2 reported speed bounds exceeded/);
  assert.match((await eng('public/d-n1/status').textContent())!,/EXCEEDS/);
  assert.match((await eng('public/d1-n1/status').textContent())!,/EXCEEDS/);
  assert(Math.abs(Number(await eng('public/d-n1/speed.rpm').textContent())-publicTakeoff.matched.n1RPM)<.051);
  assert(Math.abs(Number(await eng('public/n1-gauge.1').textContent())-publicTakeoff.matched.n1RPM/3600*100)<.0051);
  for (const id of ['hot-combustor-outlet','hot-turbine-inlet']) {
    const ref=publicReport.Comparisons.find(q=>q.ID===id)!;
    const row=page.locator(`[data-public-comparison="${id}"]`);
    assert.equal(await row.getAttribute('data-public-status'),ref.Status);
    assert.equal(ref.Status,'speed-incompatible');
    assert((await row.innerText()).includes(ref.Prediction.toFixed(2)+' K'));
    assert((await row.innerText()).includes('33.3 C'));
    assert((await row.innerText()).includes(ref.Command.fuelFlowKGS.toFixed(5)+' kg/s'));
  }
  const nominalIdle=page.locator('[data-public-comparison=nominal-ground-idle-n2]');
  assert.equal(await nominalIdle.getAttribute('data-public-status'),'conditions-missing');
  assert.equal(await nominalIdle.locator('td').nth(2).textContent(),'—');
  assert.equal(await page.locator('[data-public-status=variant-mismatch]').count(),12);
  await page.locator('.public-validation').screenshot({path:path.join(root,'public-validation-preview.png')});
  await page.locator('[data-render-lto=idle]').click();
  await rendered();
  const publicIdle=await cycleState();
  assert.match((await eng('public/status').textContent())!,/Within reported speed bounds/);
  assert(Math.abs(Number(await eng('public/d-n2/speed.rpm').textContent())-publicIdle.matched.n2RPM)<.051);
  assert(await canvas.evaluate(element=>element===document.querySelector('canvas')));
  assert.deepEqual(requests,[]);
  report.checks.push({name:'public speed bounds and qualified station comparisons',observed:{takeoff:{n1RPM:publicTakeoff.matched.n1RPM,failedBounds:['d-n1','d1-n1']},idle:{n2RPM:publicIdle.matched.n2RPM,withinBounds:true},referenceComparisons:18,matchedMeasuredPoints:0,hotComparisons:publicReport.Comparisons.filter(q=>q.ID.startsWith('hot-')),referenceDataSHA256:publicReport.ReferenceDataSHA256,requests:0,capture:'public-validation-preview.png'}});

  await click('Cycle design');
  assert.deepEqual((await cycleState()).result, baselineCycle.result);
  await click('Pause rotation');
  const paused = await sceneSummary();
  assert.equal(paused.animation.paused, true);
  assert(paused.clock > 0, 'pause must keep the running pose, not reset to zero');
  const stopped1 = await page.locator('canvas').screenshot();
  await page.waitForTimeout(700);
  const stopped2 = await page.locator('canvas').screenshot();
  assert(stopped1.equals(stopped2), 'static study must keep identical pixels');
  assert.equal((await sceneSummary()).clock, paused.clock);
  report.checks.push({ name: 'pause at current pose', observed: { clock: paused.clock, pixelResult: 'identical canvas pixels across 700 ms' } });
  await click('Exterior');
  assert.equal((await sceneSummary()).objects, 88);
  assert.equal((await sceneSummary()).visibleObjects, 76);
  assert.equal((await sceneSummary()).clock, paused.clock);
  assert.deepEqual((await sceneSummary()).camera, paused.camera);
  await page.screenshot({ path: path.join(output, 'exterior.png'), fullPage: true });
  await click('Cutaway');
  await click('Side');
  assert(Math.abs((await sceneSummary()).camera.x + .1) < 1e-6);
  await page.screenshot({ path: path.join(output, 'side.png'), fullPage: true });
  await click('Intake');
  assert(Math.abs((await sceneSummary()).camera.x + 11.5) < 1e-6);
  await page.screenshot({ path: path.join(output, 'intake.png'), fullPage: true });
  await click('Perspective');
  const cameraBefore = (await sceneSummary()).camera;
  const box = (await page.locator('canvas').boundingBox())!;
  await page.mouse.move(box.x + box.width * .55, box.y + box.height * .5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .62, box.y + box.height * .55, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const cameraAfterOrbit = (await sceneSummary()).camera;
  assert.notEqual(cameraAfterOrbit.x, cameraBefore.x, 'drag must orbit camera');
  await page.mouse.wheel(0, -200);
  await page.waitForTimeout(300);
  assert.notEqual((await sceneSummary()).camera.z, cameraAfterOrbit.z, 'wheel must zoom camera');
  await click('Exterior');
  await click('Cutaway');
  await page.goBack();
  await page.waitForFunction(() => document.querySelector('.viewer')!.getAttribute('data-period') === 'exterior');
  await page.goForward();
  await page.waitForFunction(() => document.querySelector('.viewer')!.getAttribute('data-period') === 'cutaway');
  assert.equal((await sceneSummary()).clock, paused.clock);
  await click('Resume rotation');
  await page.waitForFunction(selector => document.querySelector<SceneMount>(selector)!.__gosxScene3DHandle.getAnimationClock().paused === false, mount);
  assert(await canvas.evaluate(element => element === document.querySelector('canvas')), 'controls must keep the same canvas');
  assert(await document.evaluate(element => element === window.document), 'controls must keep the same document');
  page.off('request', collect);
  assert.deepEqual(requests, [], 'controls must not navigate or fetch application data');
  report.checks.push({ name: 'immediate controls preserve scene', observed: 'same document and canvas; zero document/fetch/XHR requests; casing preserves camera and clock; camera presets, orbit, zoom, Back/Forward and resume pass' });

  await visit('?shell=bad&view=bad&motion=bad&unknown=discard');
  assert.equal(await page.getByRole('button', { name: 'Cutaway', exact: true }).getAttribute('aria-pressed'), 'true');
  report.checks.push({ name: 'invalid query values', observed: 'default cutaway/perspective/animation restored' });
  await visit('?model=jt9d&backend=webgl');
  assert.equal((await cycleState()).mode, 'mapped');
  assert(Math.abs((await cycleState()).result.netThrustN - 213500) < .01);
  assert(await page.locator(mount).evaluate((e: SceneMount) =>
    e.__gosxScene3DState.groups.every(g => !g._spinProgramInvalidated)), 'initial SSR point must not dispatch a redundant renderer mutation');
  await page.locator('[data-render-lto=idle]').click();
  await rendered();
  assert(Math.abs((await cycleState()).result.netThrustN-14945) < .01, 'first viewer input must work after the SSR no-op');
  assert(Math.abs((await sceneSummary()).groups[0].spinX-idleMap.matched.n1RPM*2*Math.PI/60/800) < 1e-10);
  report.checks.push({ name: 'mapped profile direct URL', observed: 'model=jt9d uses the SSR-authored spools without a redundant initial command transaction; the first idle input loads the command bridge and updates the live renderer' });

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  const phone = await mobile.newPage();
  phone.on('pageerror', error => report.errors.push(error.message));
  await visit('?backend=webgl', phone);
  await fit(phone, 'mobile');
  assert.equal((await sceneSummary(phone)).reducedMotion, 'true');
  const reduced1 = await phone.locator('canvas').screenshot();
  await phone.waitForTimeout(700);
  const reduced2 = await phone.locator('canvas').screenshot();
  assert(reduced1.equals(reduced2), 'reduced motion must keep identical pixels');
  await phone.screenshot({ path: path.join(output, 'mobile.png'), fullPage: true });
  await phone.screenshot({ path: path.join(root, 'mobile-preview.png'), fullPage: true });
  await phone.getByRole('button', { name: 'Cruise', exact: true }).tap();
  const phoneCycle = await phone.locator('#cycle-workbench').evaluate(e => JSON.parse(e.getAttribute('data-cycle-state')!));
  assert.equal(phoneCycle.result.inputs.mach, .78, 'touch preset must solve the mobile cycle');
  assert.equal(phoneCycle.valid, true);
  const scrollableTable = phone.getByRole('region', { name: 'Scrollable station conditions' });
  await scrollableTable.evaluate(e => { e.scrollLeft = e.scrollWidth; });
  assert(await scrollableTable.evaluate(e => e.scrollLeft > 0), 'all station columns must remain reachable on mobile');
  await phone.getByRole('button', { name: 'JT9D maps', exact: true }).tap();
  await phone.getByRole('button', { name: 'Climbout 85%', exact: true }).tap();
  const mappedPhone = await phone.locator('#cycle-workbench').evaluate(e => JSON.parse(e.getAttribute('data-cycle-state')!));
  assert.equal(mappedPhone.mode, 'mapped');
  assert(mappedPhone.valid);
  assert(Math.abs(mappedPhone.result.netThrustN - nativeClimbout.predictedThrustN) < .02);
  await fit(phone, 'mapped mobile');
  await phone.screenshot({ path: path.join(root, 'mapped-mobile-preview.png'), fullPage: true });
  await rendered(phone);
  const reducedClock = (await sceneSummary(phone)).animation.timeSeconds;
  await phone.locator('[data-render-lto=idle]').tap();
  await rendered(phone);
  const mobileIdle = await phone.locator('#cycle-workbench').evaluate(e => JSON.parse(e.getAttribute('data-cycle-state')!));
  assert(mobileIdle.valid && Math.abs(mobileIdle.result.netThrustN-14945) < .01);
  assert.equal((await sceneSummary(phone)).animation.timeSeconds, reducedClock, 'solver updates must respect reduced motion');
  const reducedIdle1 = await phone.locator('canvas').screenshot();
  await phone.waitForTimeout(700);
  const reducedIdle2 = await phone.locator('canvas').screenshot();
  assert(reducedIdle1.equals(reducedIdle2));
  await phone.locator('.viewer').screenshot({path:path.join(root,'idle-mobile-preview.png')});
  const mobileStationTable = phone.getByRole('region',{name:'Full station thermodynamics',exact:true});
  await mobileStationTable.evaluate(e=>{e.scrollLeft=e.scrollWidth;});
  assert(await mobileStationTable.evaluate(e=>e.scrollLeft>0));
  assert(Math.abs(Number(await phone.locator('[data-eng-key="fuel/heat-to-gas.W"]').textContent())-.2054*43*.99) < .0006);
  await phone.locator('#engineering-overview').screenshot({path:path.join(root,'engineering-mobile-preview.png')});
  const phonePublic=phone.getByRole('region',{name:'Live public RPM limit checks',exact:true});
  await phonePublic.evaluate(e=>{e.scrollLeft=e.scrollWidth;});
  assert(await phonePublic.evaluate(e=>e.scrollLeft>0));
  assert.match((await phone.locator('[data-eng-key=\"public/status\"]').first().textContent())!,/Within reported speed bounds/);
  await phone.locator('.public-validation').screenshot({path:path.join(root,'public-validation-mobile-preview.png')});
  report.checks.push({name:'mobile engineering tables and plots',observed:{width:390,allStationColumnsReachable:true,liveIdleHeatMW:.2054*43*.99,capture:'engineering-mobile-preview.png'}});

  report.checks.push({name:'mobile idle render with reduced motion',observed:{point:mobileIdle.matched,clock:reducedClock,pixelsStableAcross700ms:true,viewerFuelSynchronized:true}});
  report.checks.push({ name: 'mobile reduced motion', observed: '390 × 844 touch viewport; identical canvas pixels across 700 ms' });
  report.checks.push({ name: 'mobile cycle controls', observed: 'touch cruise preset updates the local solver; station flow column reachable by scrolling' });
  await mobile.close();

  const noScript = await browser.newContext({ javaScriptEnabled: false });
  const staticPage = await noScript.newPage();
  await staticPage.goto(base, { waitUntil: 'load' });
  assert.equal(await staticPage.locator('[data-cycle-output=net-thrust]').textContent(), '99.5');
  assert(Number(await staticPage.locator('[data-eng-key="fuel/chemical-power.W"]').textContent())>0);
  assert((await staticPage.locator('[data-eng-key="plot/ts-path"]').getAttribute('d'))!.startsWith('M'));

  assert(await staticPage.locator('[name=altitudeM]').isDisabled());
  assert.equal(await staticPage.locator('[data-cycle-station]').count(), 8);
  await staticPage.goto(`${base}/?model=jt9d`, { waitUntil: 'load' });
  assert.equal(await staticPage.locator('[data-cycle-output=net-thrust]').textContent(), '213.5');
  assert.match((await staticPage.locator('[data-eng-key=\"public/d-n1/status\"]').textContent())!,/EXCEEDS/);
  assert.equal(await staticPage.locator('[data-public-comparison]').count(),18);
  report.checks.push({ name: 'server calculated fallback', observed: 'initial thrust and eight stations render without JavaScript; interactive controls remain disabled' });
  await noScript.close();

  const materialContext=await browser.newContext({viewport:{width:1440,height:1080},deviceScaleFactor:1,reducedMotion:'reduce'});
  const materialPage=await materialContext.newPage();
  await materialPage.goto(`${base}/?model=jt9d&backend=webgl`,{waitUntil:'networkidle'});
  await ready(materialPage);
  const materialSnapshot=()=>materialPage.locator(mount).evaluate((e: SceneMount)=>({clock:e.__gosxScene3DHandle.getAnimationClock(),materials:Object.fromEntries([...e.__gosxScene3DState.objects].filter(([id])=>['fan','spinner','nacelle','hp-turbine','lp-turbine-0','combustor-liner'].includes(id)).map(([id,o])=>[id,{color:o.color,metalness:o.metalness,roughness:o.roughness,normalMap:o.normalMap,roughnessMap:o.roughnessMap}])),requests:performance.getEntriesByType('resource').filter((r): r is PerformanceResourceTiming=>r.name.includes('/materials/')).map(r=>({url:r.name,bytes:r.transferSize}))}));
  const studio=await materialSnapshot();
  assert.equal(studio.materials.fan.metalness,1);
  assert.equal(studio.materials['hp-turbine'].metalness,0);
  assert.equal(studio.materials.nacelle.metalness,0);
  assert.equal(studio.materials['lp-turbine-0'].metalness,1);
  assert.equal(studio.materials['combustor-liner'].color,'#8b8172');
  assert.equal(studio.clock.timeSeconds,0);
  const assets=[];
  for(const name of ['studio-v1.png','brushed-normal-v1.png','brushed-roughness-v1.png']){
    const bytes=await readFile(path.join(root,'public/materials',name));
    const response=await materialPage.request.get(`${base}/materials/${name}`);
    assert.equal(response.status(),200);assert.match(response.headers()['content-type'],/image\/png/);
    assert((await response.body()).equals(bytes));assets.push({name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});
  }
  assert(studio.requests.length>=3);
  await materialPage.locator('canvas').screenshot({path:path.join(root,'materials-after.png')});
  const materialState=await materialPage.locator('#cycle-workbench').getAttribute('data-cycle-state');
  await materialPage.locator('[data-thermal-toggle]').click();await rendered(materialPage);
  const diagnostic=await materialSnapshot();
  assert.notEqual(diagnostic.materials['combustor-liner'].color,studio.materials['combustor-liner'].color);
  assert.equal(diagnostic.materials['combustor-liner'].normalMap,studio.materials['combustor-liner'].normalMap);
  assert.equal(diagnostic.materials['combustor-liner'].roughness,studio.materials['combustor-liner'].roughness);
  assert.equal(await materialPage.locator('#cycle-workbench').getAttribute('data-cycle-state'),materialState);
  assert.equal(diagnostic.clock.timeSeconds,studio.clock.timeSeconds);
  await materialPage.locator('[data-thermal-toggle]').click();await rendered(materialPage);
  assert.deepEqual((await materialSnapshot()).materials,studio.materials);
  await materialPage.getByRole('button',{name:'Exterior',exact:true}).click();
  await materialPage.waitForFunction(()=>document.querySelector<SceneMount>('[data-gosx-scene3d]')!.__gosxScene3DState.objects.get('nacelle-cover')!.visible===true);
  await materialPage.locator('canvas').screenshot({path:path.join(root,'materials-exterior-preview.png')});
  await materialPage.getByRole('button',{name:'Cutaway',exact:true}).click();
  await materialPage.setViewportSize({width:390,height:844});
  await ready(materialPage);
  assert(await materialPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await materialPage.locator('.viewer').screenshot({path:path.join(root,'materials-mobile-preview.png')});
  report.checks.push({name:'studio palette, shared surface maps and independent thermal diagnostic',observed:{studio,diagnostic,assets,authoredTextureBytes:assets.reduce((n,a)=>n+a.bytes,0),geometryUnchanged:true,operatingPointUnchangedOnTintToggle:true,captures:['materials-after.png','materials-exterior-preview.png','materials-mobile-preview.png'],environment:'Generated LDR studio reflection, not a measured or prefiltered HDR probe'}});
  await materialContext.close();

  await visit('?backend=webgpu');
  // A created device is not a submitted image. Wait for multiple WebGPU
  // frames, or for the renderer's explicit device-loss fallback to settle.
  await page.waitForFunction(selector => {
    const element = document.querySelector(selector)!;
    return element.getAttribute('data-gosx-scene3d-renderer') === 'webgl' ||
      Number(element.getAttribute('data-gosx-scene3d-webgpu-frame-seq')) >= 3;
  }, mount);
  const gpuBefore = await page.locator('canvas').screenshot();
  await page.waitForTimeout(700);
  const gpuAfter = await page.locator('canvas').screenshot();
  assert(!gpuBefore.equals(gpuAfter), 'preferred backend or fallback must draw visible moving geometry');
  const gpu = await sceneSummary();
  await page.screenshot({ path: path.join(output, 'webgpu.png'), fullPage: true });
  report.checks.push({ name: 'WebGPU preference', observed: gpu });
  assert(['webgl', 'webgpu'].includes(gpu.backend!), 'must render or explicitly fall back');
  assert.equal(report.errors.length, 0, report.errors.join('\n'));
  report.result = 'pass';
} catch (error) {
  report.result = 'fail';
  report.failure = (error as Error).stack;
  throw error;
} finally {
  await writeFile(path.join(output, 'verification.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ result: report.result, checks: report.checks.map(c => c.name), failure: report.failure, errors: report.errors }, null, 2));
  await browser.close();
}
