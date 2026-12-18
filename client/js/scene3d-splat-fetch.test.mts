import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchSplatManifest, fetchSplatPage } from '../runtime/scene3d/splat-fetch.ts';
import { validateSplatManifest } from '../runtime/scene3d/splat-stream.ts';

const raw = () => ({ version: 1, count: 1, pages: [{ id: 0, offset: 0, count: 1, min: [0,0,0], max: [1,1,1], shScale: 0, children: [] }] });
const page = validateSplatManifest(raw()).pages[0]!;
const signal = () => new AbortController().signal;
const bytes = (n: number) => new Uint8Array(n).buffer;

test('manifest fetch validates JSON and caps streamed response size', async () => {
  const manifest = await fetchSplatManifest(async () => new Response(JSON.stringify(raw())), '/manifest', signal());
  assert.equal(manifest.count, 1);
  await assert.rejects(fetchSplatManifest(async () => new Response('{'), '/', signal()), /invalid splat/);
  const oversized = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(24 * 1024 * 1024 + 1)); } });
  await assert.rejects(fetchSplatManifest(async () => new Response(oversized), '/', signal()), /too large/);
});

test('page fetch sends exact range and validates range headers and byte count', async () => {
  let request: RequestInfo | URL | undefined;
  let init: RequestInit | undefined;
  const ok = await fetchSplatPage(async (input, options) => { request = input; init = options; return new Response(bytes(48), { status: 206, headers: { 'Content-Range': 'bytes 0-47/48' } }); }, '/asset', page, 1, signal());
  assert.equal(request, '/asset');
  assert.equal(new Headers(init?.headers).get('range'), 'bytes=0-47');
  assert.equal(ok.byteLength, 48);
  for (const headers of [{ 'Content-Range': 'bytes 1-48/48' }, { 'Content-Range': 'bytes 0-47/96' }, {}] as HeadersInit[]) {
    await assert.rejects(fetchSplatPage(async () => new Response(bytes(48), { status: 206, headers }), '/', page, 1, signal()), /Content-Range/);
  }
  await assert.rejects(fetchSplatPage(async () => new Response(bytes(49), { status: 206, headers: { 'Content-Range': 'bytes 0-47/48' } }), '/', page, 1, signal()), /too large/);
  await assert.rejects(fetchSplatPage(async () => new Response(bytes(47), { status: 206, headers: { 'Content-Range': 'bytes 0-47/48' } }), '/', page, 1, signal()), /length/);
});

test('200 is accepted only as a whole file with declared exact length', async () => {
  const full = await fetchSplatPage(async () => new Response(bytes(48), { status: 200, headers: { 'Content-Length': '48' } }), '/', page, 1, signal());
  assert.equal(full.byteLength, 48);
  await assert.rejects(fetchSplatPage(async () => new Response(bytes(48), { status: 200, headers: { 'Content-Length': '48' } }), '/', page, 2, signal()), /ignored Range/);
  for (const bad of [{ ...page, count: 0 }, { ...page, offset: 1 }]) {
    await assert.rejects(fetchSplatPage(async () => { throw Error('unexpected fetch'); }, '/', bad, 2, signal()), /bounds/);
  }
  await assert.rejects(fetchSplatPage(async () => new Response(bytes(48), { status: 200 }), '/', page, 1, signal()), /Content-Length/);
});
