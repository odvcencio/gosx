// Ocean.Presentation on a Gerstner sea: its clock, drift and sea-state transition.
// A spectral sea takes the same settings from its graph.
(function() {
  const EASED = { waveHeight: 0.8, waveLength: 18, choppiness: 0.6, speed: 1, windDirection: 0 };
  const scratch = new Float32Array(84);
  // apply rewrites the waves of data (the layout of sceneOceanUniformData) and returns the water frame: wave time, the integrated drift
  // offset and the rates. holder keeps the frame between calls; the renderer, the vessel and the host's reading share the mount's.
  function apply(holder: any, ocean: any, seconds: number, data: any) {
    const view = ocean && ocean.presentation;
    if (!view || !holder) { if (holder) holder.__gosxOceanDrift = null; api.sea = null; return null; }
    const scale = Number.isFinite(view.timeScale) ? view.timeScale : 1, driftX = view.waterDriftX || 0, driftZ = view.waterDriftZ || 0;
    let state = holder.__gosxOceanDrift;
    if (!state) {
      state = holder.__gosxOceanDrift = { at: seconds, time: seconds * scale, x: seconds * driftX, z: seconds * driftZ, sea: {} as any, turns: [] as number[] };
      for (const key in EASED) state.sea[key] = Number.isFinite(ocean[key]) ? ocean[key] : (EASED as any)[key];
    }
    const dt = seconds - state.at;
    state.at = seconds; state.time += dt * scale; state.x += dt * driftX; state.z += dt * driftZ;
    state.scale = scale; state.driftX = driftX; state.driftZ = driftZ;
    // A new sea state arrives over transitionSeconds of presentation time.
    const span = view.transitionSeconds > 0 ? view.transitionSeconds : 20;
    for (const key in EASED) {
      const target = Number.isFinite(ocean[key]) ? ocean[key] : (EASED as any)[key];
      let change = target - state.sea[key];
      if (key === "windDirection") change = ((change % 360) + 540) % 360 - 180;
      if (change === 0 || !(dt > 0)) continue;
      if (!state.from || state.from[key] !== target) { (state.from ||= {})[key] = target; (state.left ||= {})[key] = span; }
      const share = Math.min(1, dt / state.left[key]);
      state.sea[key] += change * share;
      state.left[key] = Math.max(1e-6, state.left[key] - dt);
    }
    const waves = window.__gosx_scene3d_ocean_waves, count = data[27];
    waves.write(state.sea, count === 4 ? "low" : "high", scratch);
    data[2] = state.time; data[3] = state.sea.speed;
    for (let i = 0; i < count; i++) {
      const b = 36 + i * 8, k = scratch[b + 2], omega = scratch[b + 3];
      // Each wave keeps its own phase history, so a changed frequency does not throw it forward by its change times the scene's age.
      state.turns[i] = state.turns[i] === undefined ? omega * state.time : state.turns[i] + omega * dt * scale;
      for (let j = 0; j < 6; j++) data[b + j] = scratch[b + j];
      data[b + 6] = (scratch[b + 6] + omega * state.time - state.turns[i] - k * (scratch[b] * state.x + scratch[b + 1] * state.z)) % (2 * Math.PI);
    }
    state.waves = data.slice(36, 84); state.waves3 = data[3];
    return api.sea = state;
  }
  // sea is the state last drawn, which readings of the mounted sea follow.
  const api = window.__gosx_scene3d_ocean_drift = { apply, sea: null as any };
})();
