// Local environment asset residency, loaded by scenes that author probes.
function wgpuProbePoint(value: any) {
  if (!value || typeof value !== "object") return null;
  const point = [value.x ?? 0, value.y ?? 0, value.z ?? 0];
  return point.every(n => Number.isFinite(n) && Number.isFinite(Math.fround(n))) ? point : null;
}

function wgpuProbeBounds(value: any) {
  const min = wgpuProbePoint(value?.min), max = wgpuProbePoint(value?.max);
  return min && max && min.every((n, i) => Math.fround(n) < Math.fround(max[i])) ? { min, max } : null;
}

function wgpuProbeDescriptor(probe: any, api: any) {
  const influence = wgpuProbeBounds(probe?.influence);
  const projection = probe?.projection == null ? influence : wgpuProbeBounds(probe.projection);
  const position = wgpuProbePoint(probe?.position);
  const fade = probe?.blendDistance === 0 || probe?.blendDistance == null ? 0.5 : probe.blendDistance;
  const intensity = probe?.intensity ?? 1;
  if (!influence || !projection || !position || !position.every((n, i) => n > projection.min[i] && n < projection.max[i]) ||
      !Number.isFinite(fade) || !(Math.fround(fade) > 0) || !Number.isFinite(Math.fround(fade)) ||
      !Number.isFinite(intensity) || intensity < 0 || !Number.isFinite(Math.fround(intensity))) return null;

  const ibl = probe.ibl;
  const radiance = api.product(ibl, "radiance", "environment-radiance", "cube", "rgba16f");
  const irradiance = api.product(ibl, "irradiance", "environment-irradiance", "cube", "rgba16f");
  const brdf = api.product(ibl, "brdfLUT", "brdf-lut", "2d", "rg16f");
  if (!radiance || !irradiance || !brdf || ![radiance, irradiance, brdf].every(product => api.isKTX2(product.uri)) ||
      radiance.faces !== 6 || irradiance.faces !== 6 || brdf.faces !== 1 ||
      radiance.width < 1 || radiance.width !== radiance.height || irradiance.width < 1 || irradiance.width !== irradiance.height ||
      irradiance.mipLevels !== 1 || brdf.mipLevels !== 1 ||
      ibl.brdfModel !== api.model() || !api.roughnessValid(ibl, radiance.mipLevels)) return null;
  return { influence, projection, position, fade, intensity, radiance, irradiance, brdf };
}

function wgpuProbeCubeCompatible(a: any, b: any) {
  return a.width === b.width && a.height === b.height && a.levels === b.levels && a.layers === 1 && b.layers === 1;
}

function wgpuProbeCubeArray(device: any, encoder: any, records: any[], label: string, texture: any, dirty: boolean[], capacity: number) {
  const { width, height, levels } = records[1];
  texture ||= device.createTexture({ label, size: [width, height, (capacity + 1) * 6], mipLevelCount: levels,
    format: "rgba16float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  for (const [slot, record] of records.entries()) if (record && dirty[slot]) for (let level = 0; level < levels; level++) {
    const size = Math.max(1, width >> level);
    encoder.copyTextureToTexture({ texture: record.texture, mipLevel: level },
      { texture, mipLevel: level, origin: [0, 0, slot * 6] }, [size, size, 6]);
  }
  return texture;
}

function releaseLocalEnvironmentProbes(state: any) {
  state?.radiance?.destroy();
  state?.irradiance?.destroy();
}

function prepareLocalEnvironmentProbes(source: any[], textureCache: any, device: any, api: any, previous: any) {
  const entries: any[] = [];
  let invalid = Math.max(0, source.length - api.capacity), reason = invalid ? "probe-limit" : "";
  const ids = new Set();
  for (const probe of source.slice(0, api.capacity)) {
    const id = typeof probe?.id === "string" ? probe.id.trim() : "";
    const descriptor = wgpuProbeDescriptor(probe, api);
    if (!descriptor || !id || ids.has(id)) { invalid++; reason = !id || ids.has(id) ? "probe-id" : "probe-descriptor"; continue; }
    ids.add(id);
    if (descriptor.intensity === 0) continue;
    const dirty = probe?.dirty ?? probe?.revision ?? probe?.version ?? 0, d = descriptor;
    const radianceHash = JSON.stringify([d.radiance.uri, d.radiance.width, d.radiance.mipLevels, dirty]);
    const irradianceHash = JSON.stringify([d.irradiance.uri, d.irradiance.width, dirty]);
    const hash = JSON.stringify([id, d.influence, d.projection, d.position, d.fade, d.intensity, radianceHash, irradianceHash, d.brdf.uri]);
    const old = previous?.entries?.find((entry: any) => entry.id === id);
    if (old?.hash === hash) { entries.push(old); continue; }
    const records = [d.radiance, d.irradiance, d.brdf].map(
      (product: any) => api.load(device, product.uri, textureCache, product, product.role, "linear"));
    entries.push({ id, hash, radianceHash, irradianceHash, descriptor, records });
  }
  const hash = JSON.stringify([entries.map(entry => entry.hash), invalid, reason]);
  return { source, entries, invalid, reason, hash, settled: previous?.hash === hash && previous.settled,
    radiance: previous?.radiance, irradiance: previous?.irradiance, radianceView: previous?.radianceView,
    irradianceView: previous?.irradianceView, brdfView: previous?.brdfView, radianceShape: previous?.radianceShape,
    irradianceShape: previous?.irradianceShape, uploadedRadiance: previous?.uploadedRadiance,
    uploadedIrradiance: previous?.uploadedIrradiance, globalRadiance: previous?.globalRadiance, globalIrradiance: previous?.globalIrradiance,
    diagnostics: previous?.diagnostics };
}

function syncLocalEnvironmentProbes(state: any, device: any, source: any[], textureCache: any, environmentBuffer: any, globalIBL: any, api: any, sceneEncoder?: any) {
  const globalRadiance = globalIBL?.radiance ?? null, globalIrradiance = globalIBL?.irradiance ?? null;
  state = prepareLocalEnvironmentProbes(source, textureCache, device, api, state);
  if (state.settled && state.globalRadiance === globalRadiance && state.globalIrradiance === globalIrradiance) return state;
  const pending = state.entries.filter((entry: any) => entry.records.some((record: any) => record.pending)).length;
  if (pending) {
    if (state.diagnostics?.pending !== pending) state.diagnostics = { active: 0, pending, failed: state.invalid, invalid: state.invalid, reason: state.reason };
    return state;
  }
  let invalid = state.invalid, uploadFailures = 0, reason = state.reason;
  const active: any[] = [], radiance = [globalRadiance], irradiance = [globalIrradiance];
  for (const entry of state.entries) {
    const d = entry.descriptor, [r, i, lut] = entry.records;
    if (entry.records.some((record: any) => record.failed)) { uploadFailures++; reason = "probe-upload"; continue; }
    if (!api.recordValid(r, d.radiance, api.model()) || !api.recordValid(i, d.irradiance, "lambert-sh9") ||
        !api.recordValid(lut, d.brdf, api.model()) || lut.layers !== 1) { invalid++; reason = "probe-container-metadata"; continue; }
    if (!wgpuProbeCubeCompatible(r, radiance[0] || radiance[1] || r) || !wgpuProbeCubeCompatible(i, irradiance[0] || irradiance[1] || i)) {
      invalid++; reason = "probe-cube-shape"; continue;
    }
    active.push(entry); radiance.push(r); irradiance.push(i);
  }
  if (active.length) {
    const rShape = [radiance[1].width, radiance[1].height, radiance[1].levels].join(":"), iShape = [irradiance[1].width, irradiance[1].height, irradiance[1].levels].join(":");
    if (state.radianceShape !== rShape) { state.radiance?.destroy(); state.radiance = state.radianceView = state.uploadedRadiance = null; state.radianceShape = rShape; }
    if (state.irradianceShape !== iShape) { state.irradiance?.destroy(); state.irradiance = state.irradianceView = state.uploadedIrradiance = null; state.irradianceShape = iShape; }
    const rTokens = [globalRadiance, ...active.map((entry: any) => entry.id + ":" + entry.radianceHash)];
    const iTokens = [globalIrradiance, ...active.map((entry: any) => entry.id + ":" + entry.irradianceHash)];
    const rDirty = rTokens.map((token: any, slot: number) => !state.radiance || state.uploadedRadiance?.[slot] !== token);
    const iDirty = iTokens.map((token: any, slot: number) => !state.irradiance || state.uploadedIrradiance?.[slot] !== token);
    if (rDirty.some(Boolean) || iDirty.some(Boolean)) {
      const encoder = sceneEncoder || device.createCommandEncoder({ label: "gosx-environment-probes" });
      state.radiance = wgpuProbeCubeArray(device, encoder, radiance, "gosx-probe-radiance", state.radiance, rDirty, api.capacity);
      state.irradiance = wgpuProbeCubeArray(device, encoder, irradiance, "gosx-probe-irradiance", state.irradiance, iDirty, api.capacity);
      if (!sceneEncoder) device.queue.submit([encoder.finish()]);
      state.uploadedRadiance = rTokens; state.uploadedIrradiance = iTokens;
      state.radianceView = state.radiance.createView({ dimension: "cube-array" });
      state.irradianceView = state.irradiance.createView({ dimension: "cube-array" });
    }
    state.brdfView = active[0].records[2].view;
    const data = new Float32Array(active.length * api.words);
    for (const [index, entry] of active.entries()) {
      const { influence, projection, position, fade, intensity } = entry.descriptor;
      data.set([...influence.min, fade, ...influence.max, intensity, ...projection.min, 0,
        ...projection.max, 0, ...position, entry.records[0].levels - 1], index * api.words);
    }
    device.queue.writeBuffer(environmentBuffer, api.offset, data);
  } else {
    releaseLocalEnvironmentProbes(state);
    state.radiance = state.irradiance = state.radianceView = state.irradianceView = state.brdfView = null;
    state.uploadedRadiance = state.uploadedIrradiance = null;
  }
  state.globalRadiance = globalRadiance; state.globalIrradiance = globalIrradiance; state.settled = true;
  state.diagnostics = { active: active.length, pending: 0, failed: invalid + uploadFailures, invalid, reason };
  if (reason) api.report(reason);
  return state;
}

window.__gosx_scene3d_environment_probes_api = { sync: syncLocalEnvironmentProbes, release: releaseLocalEnvironmentProbes };
