  // Packs scene lights into the WebGPU light buffer.
  // Lights
  // WebGL2 shares codes 0..4 (ambient/probe, directional, point, spot,
  // hemisphere). Area lights use 5 and sample the fitted GGX table once ready.

  // One Light is 7 * vec4f. Keep in step with the WGSL struct.
  var SCENE_WEBGPU_LIGHT_FLOATS = 28;
  var SCENE_WEBGPU_LIGHT_BYTES = SCENE_WEBGPU_LIGHT_FLOATS * 4;

  // WGSL bounds the loop with arrayLength(&lights). Report overflows.
  var SCENE_WEBGPU_LIGHT_CAPACITY_MIN = 8;
  var SCENE_WEBGPU_LIGHT_CAPACITY_MAX = 256;

  // sceneWebGPULightCapacityFor returns the storage capacity that holds count
  // lights: a power of two, at least the minimum, never past the maximum.
  function sceneWebGPULightCapacityFor(count: any) {
    var wanted = Math.max(0, Math.floor(Number(count) || 0)), c = SCENE_WEBGPU_LIGHT_CAPACITY_MIN;
    while (c < wanted && c < SCENE_WEBGPU_LIGHT_CAPACITY_MAX) c *= 2;
    return Math.min(c, SCENE_WEBGPU_LIGHT_CAPACITY_MAX);
  }

  // sceneWebGPULightTypeCode maps a light IR kind to its WGSL type code.
  // Directionless lights share code 0. PBR accumulates probes that have
  // coefficients separately, so their contribution varies with the normal.
  function sceneWebGPULightTypeCode(kind: any) {
    switch (kind) {
      case "ambient": return 0;
      case "light-probe": return 0;
      case "directional": return 1;
      case "point": return 2;
      case "spot": return 3;
      case "hemisphere": return 4;
      case "rect-area": return 5;
      default: return 2;
    }
  }

  // sceneWebGPUCachedColor parses a light color once per distinct string.
  function sceneWebGPUCachedColor(value: any, fallback: any, cache: any) {
    var cached = typeof value === "string" ? cache?.[value] : null;
    if (cached) return cached;
    var rgba = sceneColorRGBA(value, fallback);
    if (typeof value === "string" && cache) cache[value] = rgba;
    return rgba;
  }

  // Construct the in-plane axes once per light. Flip up so the emitting
  // side (negative dot with the cross product) follows Direction.
  function sceneWebGPURectAreaBasis(light: any, out: any) {
    const norm3 = (x: number, y: number, z: number, fx: number, fy: number, fz: number) => {
      const l = Math.hypot(x, y, z);
      return l > 1e-6 ? [x / l, y / l, z / l] : [fx, fy, fz];
    };
    const [nx, ny, nz] = norm3(sceneNumber(light?.directionX, 0), sceneNumber(light?.directionY, -1), sceneNumber(light?.directionZ, 0), 0, -1, 0);
    const [ax, ay, az] = Math.abs(nz) > 0.9 ? [1, 0, 0] : [0, 0, 1];
    const [rx, ry, rz] = norm3(ay * nz - az * ny, az * nx - ax * nz, ax * ny - ay * nx, 1, 0, 0);
    const hw = Math.max(0, sceneNumber(light?.width, 1)) * 0.5, hh = Math.max(0, sceneNumber(light?.height, 1)) * 0.5;
    out[0] = rx * hw; out[1] = ry * hw; out[2] = rz * hw;
    out[3] = (nz * ry - ny * rz) * hh; out[4] = (nx * rz - nz * rx) * hh; out[5] = (ny * rx - nx * ry) * hh;
    return out;
  }

  var _sceneWebGPURectBasis = new Float32Array(6);

  // Mirror WebGL2 defaults and count empty spot cones for diagnostics.
  function sceneWebGPUPackLights(lightArray: any, count: any, out: any, colorCache: any, physical: any = false) {
    var census = {
      count: 0,
      spot: 0,
      spotEmptyCone: 0,
      hemisphere: 0,
      rectArea: 0,
      lightProbe: 0,
      lightProbeWithCoefficients: 0,
    };
    var list = Array.isArray(lightArray) ? lightArray : [], sn = sceneNumber;
    var limit = Math.max(0, Math.min(Math.floor(Number(count) || 0), list.length));
    for (var i = 0; i < limit; i++) {
      var light = list[i] || {}, kind = typeof light.kind === "string" ? light.kind.toLowerCase() : "", typeCode = sceneWebGPULightTypeCode(kind), b = i * SCENE_WEBGPU_LIGHT_FLOATS;
      var lc = sceneWebGPUCachedColor(light.color, [1, 1, 1, 1], colorCache), gc = sceneWebGPUCachedColor(light.groundColor, [0, 0, 0, 1], colorCache);
      out.set([
        sn(light.x, 0), sn(light.y, 0), sn(light.z, 0), typeCode,
        sn(light.directionX, 0), sn(light.directionY, -1), sn(light.directionZ, 0), sn(light.intensity, 1),
        wgpuLightChannel(lc[0], physical), wgpuLightChannel(lc[1], physical), wgpuLightChannel(lc[2], physical), sn(light.range, 0),
        sn(light.decay, 2), sn(light.shadowBias, 0.005), light.castShadow ? 1 : 0, sn(light.angle, 0),
        wgpuLightChannel(gc[0], physical), wgpuLightChannel(gc[1], physical), wgpuLightChannel(gc[2], physical), clamp01(sn(light.penumbra, 0)),
      ], b);
      if (typeCode === 5) {
        sceneWebGPURectAreaBasis(light, _sceneWebGPURectBasis);
        out.set([_sceneWebGPURectBasis[0], _sceneWebGPURectBasis[1], _sceneWebGPURectBasis[2], 0, _sceneWebGPURectBasis[3], _sceneWebGPURectBasis[4], _sceneWebGPURectBasis[5], 0], b + 20);
      } else {
        out.fill(0, b + 20, b + 28);
      }
      census.count += 1;
      if (typeCode === 3) { census.spot += 1; if (!(sn(light.angle, 0) > 0)) census.spotEmptyCone += 1; }
      else if (typeCode === 4) census.hemisphere += 1;
      else if (typeCode === 5) census.rectArea += 1;
      if (kind === "light-probe") {
        census.lightProbe += 1;
        if (Array.isArray(light.coefficients) && light.coefficients.length) { census.lightProbeWithCoefficients++; out[b + 23] = 1; }
      }
    }
    return census;
  }

  // sceneWebGPUReportLightingIssue routes one lighting diagnostic to the shared
  // issue channel. Authors cannot see a wrong image on a backend they do not
  // run, so every known deviation reports itself.
  function sceneWebGPUReportLightingIssue(record: any) {
    try {
      if (typeof window !== "undefined" && window.__gosx && typeof window.__gosx.reportIssue === "function") {
        window.__gosx.reportIssue(record);
        return true;
      }
    } catch (e) {
      // Fall through to the console below.
    }
    if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn("[gosx] scene3d lighting: " + (record && record.message));
    }
    return false;
  }

  // sceneWebGPULightIssues turns a census plus a light total into the list of
  // diagnostics an author must see. Pure, so a test can check it without a GPU.
  function sceneWebGPULightIssues(census: any, requested: any, capacity: any) {
    var issues = [];
    var total = Math.max(0, Math.floor(Number(requested) || 0));
    var cap = Math.max(0, Math.floor(Number(capacity) || 0));
    if (total > cap) {
      issues.push({
        code: "light-cap",
        message: total + " lights declared; WebGPU draws the first " + cap + ".",
      });
    }
    if (census && census.spotEmptyCone > 0) {
      issues.push({
        code: "spot-empty-cone",
        message: census.spotEmptyCone + " spot light(s) have Angle 0: the cone is empty and adds no light.",
      });
    }
    if (census && census.rectArea > 0 && !census.rectLTCReady) {
      issues.push({
        code: "rect-area-specular",
        message: census.rectArea + " rect-area light(s) use a representative point while the fitted LTC table is unavailable.",
      });
    }
    return issues;
  }

  // Publish the pure light helpers so tests can check the packing, the type
  // mapping, and the diagnostics without a GPU.
  if (typeof window !== "undefined" && window.__gosx_scene3d_api) {
    Object.assign(window.__gosx_scene3d_api, {
      sceneWebGPULightTypeCode, sceneWebGPUPackLights, sceneWebGPURectAreaBasis, sceneWebGPULightCapacityFor, sceneWebGPULightIssues,
      SCENE_WEBGPU_LIGHT_FLOATS, SCENE_WEBGPU_LIGHT_BYTES, SCENE_WEBGPU_LIGHT_CAPACITY_MAX,
    });
  }
