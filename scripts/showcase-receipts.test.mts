import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const collector = new URL('showcase-receipts.mts', import.meta.url).pathname;

type TestContext = { after(fn: () => void): void };
type Report = { audits: Record<string, { numericValue?: unknown }> };
type Run = { tbtMs: number; lcpElement: { selector: string } };
type Page = { path: string; app?: string; median: unknown; runs: Run[] };
const routes = ['/', '/docs', '/docs/getting-started/', '/docs/scene3d', '/demos/', '/demos/water', '/capabilities/', '/performance/', '/counter/'];

function fixture(t: TestContext) {
  // Synthetic Lighthouse/GPU reports exercise the real collector without Chrome.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gosx-receipts-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const evidence = path.join(root, 'evidence');
  const dist = path.join(root, 'dist');
  const output = path.join(root, 'receipts.json');
  const write = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  const reportFile = (route: string, run: number) => path.join(evidence, 'lighthouse', (route.replace(/^\//, '').replaceAll('/', '_') || 'home') + '-run' + run + '.json');
  const meta = {
    measuredAt: '2026-12-03T12:00:00Z', commit: 'a'.repeat(40), tree: 'b'.repeat(40),
    featuredPath: '/demos/water',
    machine: { name: 'Test fixture', os: 'Test OS', cpu: 'Test CPU', memoryGiB: 16, loadAverage: '0 0 0' },
    lighthouseLoadAverageStart: '0 0 0', lighthouseLoadAverageEnd: '0 0 0',
    quickstart: { coldSeconds: 12, warmSeconds: 1 },
  };
  write(path.join(evidence, 'measurement-meta.json'), meta);
  for (const route of routes) {
    for (let run = 1; run <= 3; run++) {
      const node = { type: 'node', selector: '#hero-' + run, snippet: '<h1 id="hero-' + run + '">' };
      const elementAudits = [
        { 'largest-contentful-paint-element': { details: { type: 'table', items: [{ node }] } } },
        { 'lcp-discovery-insight': { details: { type: 'list', items: [{ type: 'table', items: [{ node }] }] } } },
        { 'lcp-breakdown-insight': { details: { type: 'list', items: [{ type: 'table', items: [] }, node] } } },
      ];
      write(reportFile(route, run), {
        lighthouseVersion: '13.5.0-fixture', userAgent: 'Fixture Chrome',
        categories: {
          performance: { score: [0.8, 0.9, 1][run - 1] }, accessibility: { score: 1 },
          'best-practices': { score: 1 }, seo: { score: 1 },
        },
        audits: {
          'cumulative-layout-shift': { numericValue: 0 },
          'largest-contentful-paint': { numericValue: [3000.125, 1000.5, 2000.25][run - 1] },
          'total-blocking-time': { numericValue: [0, 200, 100][run - 1] },
          'first-contentful-paint': { numericValue: [1200, 800, 1000][run - 1] },
          'speed-index': { numericValue: [1600, 1000, 1300][run - 1] },
          ...elementAudits[run - 1],
        },
      });
    }
  }
  write(path.join(evidence, 'gpu/gpu-showcase-receipts.json'), ['webgpu', 'webgl'].map(backend => ({
    path: '/demos/water', backend, vp: 'd1440', errors: [], firstDrawMs: 100,
    stats: { rafCpu: { p95: 2 }, drawCadence: { n: 240, p50: 16.67, p95: 18 }, attrs: { 'data-gosx-scene3d-renderer': backend } },
  })));
  write(path.join(evidence, 'gpu/browser-version.json'), { Browser: 'Fixture GPU Chrome' });
  fs.mkdirSync(path.join(dist, 'assets/runtime'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'assets/runtime/bootstrap.js'), 'console.log("fixture");');
  fs.writeFileSync(path.join(dist, 'assets/runtime/gosx-runtime.wasm'), Buffer.from([0, 97, 115, 109]));
  return {
    meta, evidence, output, write, reportFile,
    run: () => spawnSync(process.execPath, [collector, evidence, dist, output], { encoding: 'utf8' }),
    mutate: (route: string, run: number, change: (report: Report) => void) => {
      const file = reportFile(route, run);
      const report: Report = JSON.parse(fs.readFileSync(file, 'utf8'));
      change(report);
      write(file, report);
    },
  };
}

test('showcase-receipts preserves receipts and records timings, LCP elements, and both new routes', (t: TestContext) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(fs.readFileSync(f.output, 'utf8'));
  assert.deepEqual(Object.keys(receipt), ['schemaVersion', 'measuredAt', 'commit', 'tree', 'featuredPath', 'machine', 'lighthouse', 'gpu', 'bundles', 'quickstart']);
  for (const key of ['measuredAt', 'commit', 'tree', 'featuredPath', 'machine'] as const) assert.deepEqual(receipt[key], f.meta[key]);
  assert.equal(receipt.lighthouse.runCount, 3);
  assert.match(receipt.lighthouse.browser, /Fixture Chrome.*13.5.0-fixture/);
  assert.equal(receipt.lighthouse.loadAverageStart, '0 0 0');
  assert.equal(receipt.lighthouse.loadAverageEnd, '0 0 0');
  assert.deepEqual(receipt.lighthouse.pages.map((page: Page) => page.path), routes);
  assert.equal(receipt.lighthouse.pages.find((page: Page) => page.path === '/counter/').app, 'scaffold');
  for (const page of receipt.lighthouse.pages) {
    assert.deepEqual(page.median, {
      performance: 90, accessibility: 100, bestPractices: 100, seo: 100, cls: 0,
      lcpMs: 2000.25, tbtMs: 100, fcpMs: 1000, speedIndexMs: 1300,
      lcpElement: { selector: '#hero-3', snippet: '<h1 id="hero-3">' },
    });
    assert.equal(page.runs[0].tbtMs, 0);
    assert.deepEqual(page.runs.map((run: Run) => run.lcpElement.selector), ['#hero-1', '#hero-2', '#hero-3']);
  }
  assert.equal(receipt.gpu.scenes[0].backends.length, 2);
  assert.equal(receipt.bundles.length, 2);
  assert.equal(receipt.quickstart.coldSeconds, 12);
  assert.equal(receipt.quickstart.warmSeconds, 1);
});

test('showcase-receipts omits unavailable LCP elements without inventing a median element', (t: TestContext) => {
  const f = fixture(t);
  f.mutate('/', 3, report => delete report.audits['lcp-breakdown-insight']);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const page = JSON.parse(fs.readFileSync(f.output, 'utf8')).lighthouse.pages[0];
  assert.ok(!('lcpElement' in page.runs[2]));
  assert.ok(!('lcpElement' in page.median));
});

test('showcase-receipts uses the supplied GPU hardware and method on a Mac', (t: TestContext) => {
  const f = fixture(t);
  f.write(path.join(f.evidence, 'measurement-meta.json'), { ...f.meta, gpuLabel: 'Apple GPU fixture', gpuMethod: 'macOS Chrome fixture' });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const gpu = JSON.parse(fs.readFileSync(f.output, 'utf8')).gpu;
  assert.equal(gpu.label, 'Apple GPU fixture');
  assert.equal(gpu.method, 'macOS Chrome fixture');
});

for (const route of ['/docs/scene3d', '/counter/']) {
  test('showcase-receipts rejects a missing run for ' + route, (t: TestContext) => {
    const f = fixture(t);
    fs.unlinkSync(f.reportFile(route, 2));
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /missing Lighthouse run/);
    assert.equal(fs.existsSync(f.output), false);
  });
}

const invalidValues: Array<[string, unknown]> = [['largest-contentful-paint', null], ['total-blocking-time', -1], ['first-contentful-paint', '1000'], ['speed-index', undefined]];
for (const [id, value] of invalidValues) {
  test('showcase-receipts rejects an invalid ' + id, (t: TestContext) => {
    const f = fixture(t);
    f.mutate('/', 1, report => { report.audits[id].numericValue = value; });
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes('invalid Lighthouse ' + id));
    assert.equal(fs.existsSync(f.output), false);
  });
}

test('showcase-receipts rejects a null category score instead of publishing 0', (t: TestContext) => {
  const f = fixture(t);
  f.mutate('/', 1, report => { (report as any).categories.accessibility.score = null; });
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /invalid Lighthouse category score accessibility/);
  assert.equal(fs.existsSync(f.output), false);
});

test('showcase-receipts accepts a numeric zero category score', (t: TestContext) => {
  const f = fixture(t);
  f.mutate('/', 1, report => { (report as any).categories.accessibility.score = 0; });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const page = JSON.parse(fs.readFileSync(f.output, 'utf8')).lighthouse.pages[0];
  assert.equal(page.runs[0].accessibility, 0);
});
