export async function create(canvas, spec, fixture) {
  if (spec.backend !== 'webgpu') throw new Error('unsupported: Bevy is built with WebGPU only');
  if (spec.shadowCount) throw new Error('unsupported: this Bevy adapter has no point shadow configuration');
  const scenes = BENCH_KIND === 'base' ? null : await import('./bevy-scenes.mts');
  const reason = scenes?.missing(spec);
  if (reason) throw new Error('unsupported: ' + reason);
  canvas.setAttribute('data-raw-handle', '1');
  const { default: init, Benchmark } = await import('/bevy/bevy.js');
  await init();
  const app = new Benchmark(spec.width, spec.height, spec.kind,
    fixture.positions, fixture.colors, fixture.sizes, fixture.lights);
  const deadline = performance.now() + 45000;
  while (!app.ready()) {
    if (performance.now() > deadline) throw new Error('Bevy initialization timed out');
    await new Promise(resolve => setTimeout(resolve, 8));
  }
  if (fixture.pose && typeof app.frame_agents !== 'function') {
    app.free();
    throw new Error('unsupported: rebuild the Bevy adapter for animated agents');
  }
  const device = globalThis.__benchDevice;
  if (!device || !canvas.getContext('webgpu')) throw new Error('Bevy WebGPU device unavailable');
  const base = { backend: 'webgpu', device,
    dispose() { app.free(); canvas.removeAttribute('data-raw-handle'); } };
  if (scenes) return scenes.build({ app, spec, fixture, base });
  return {
    ...base,
    frame(index) {
      if (fixture.pose) app.frame_agents(index, fixture.pose.update(index));
      else app.frame(index);
    },
  };
}
