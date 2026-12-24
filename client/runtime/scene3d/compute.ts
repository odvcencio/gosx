  // compute.ts — GPU compute particle system for GoSX Scene3D.
  // @ts-check
  // WGSL compute shaders for particle simulation + JS CPU fallback.
  // Shared IIFE scope: sceneNumber, sceneColorRGBA available from scene-math.js.

  /**
   * @typedef {object} GoSXSceneComputeSystem
   * @property {(deltaTime?: number) => unknown} update
   * @property {() => void} dispose
   */

  // --- WGSL Compute Shader Source ---

  var SCENE_COMPUTE_PARTICLE_SOURCE = [
    "struct Particle {",
    "    posX: f32, posY: f32, posZ: f32,",
    "    velX: f32, velY: f32, velZ: f32,",
    "    age: f32,",
    "    lifetime: f32,",
    "};",
    "",
    "struct RenderVertex {",
    "    posX: f32, posY: f32, posZ: f32,",
    "    size: f32,",
    "    r: f32, g: f32, b: f32, a: f32,",
    "};",
    "",
    "struct SimParams {",
    "    deltaTime: f32,",
    "    totalTime: f32,",
    "    count: u32,",
    "    _pad0: u32,",
    "    emitterKind: u32,",
    "    emitterX: f32, emitterY: f32, emitterZ: f32,",
    "    emitterRadius: f32,",
    "    emitterRate: f32,",
    "    emitterLifetime: f32,",
    "    emitterOnce: u32,",
    "    emitterArms: u32,",
    "    emitterWind: f32,",
    "    emitterScatter: f32,",
    "    emitterRotX: f32, emitterRotY: f32, emitterRotZ: f32,",
    "    _pad2: u32,",
    "    sizeStart: f32, sizeEnd: f32,",
    "    colorStartR: f32, colorStartG: f32, colorStartB: f32,",
    "    colorEndR: f32, colorEndG: f32, colorEndB: f32,",
    "    opacityStart: f32, opacityEnd: f32,",
    "    forceCount: u32,",
    "    bounds: f32,",
    "};",
    "",
    "struct Force {",
    "    kind: u32,",
    "    strength: f32,",
    "    dirX: f32, dirY: f32, dirZ: f32,",
    "    frequency: f32,",
    "    _pad0: f32, _pad1: f32,",
    "};",
    "",
    "@group(0) @binding(0) var<storage, read_write> particles: array<Particle>;",
    "@group(0) @binding(1) var<storage, read_write> renderData: array<RenderVertex>;",
    "@group(0) @binding(2) var<uniform> params: SimParams;",
    "@group(0) @binding(3) var<storage, read> forces: array<Force>;",
    "",
    "fn hash(seed: u32) -> f32 {",
    "    var s = seed;",
    "    s = s ^ (s >> 16u);",
    "    s = s * 0x45d9f3bu;",
    "    s = s ^ (s >> 16u);",
    "    s = s * 0x45d9f3bu;",
    "    s = s ^ (s >> 16u);",
    "    return f32(s) / f32(0xffffffffu);",
    "}",
    "",
    "fn hash2(a: u32, b: u32) -> f32 {",
    "    return hash(a * 1597334677u + b * 3812015801u);",
    "}",
    "",
    "fn emitPoint(index: u32, p: SimParams) -> Particle {",
    "    var out: Particle;",
    "    let spread = scatterOffset(index, p);",
    "    out.posX = spread.x;",
    "    out.posY = spread.y;",
    "    out.posZ = spread.z;",
    "    out.velX = (hash2(index, 0u) - 0.5) * 0.1;",
    "    out.velY = (hash2(index, 1u) - 0.5) * 0.1;",
    "    out.velZ = (hash2(index, 2u) - 0.5) * 0.1;",
    "    out.age = 0.0;",
    "    out.lifetime = particleLifetime(index, p);",
    "    return out;",
    "}",
    "",
    "fn emitSphere(index: u32, p: SimParams) -> Particle {",
    "    var out: Particle;",
    "    let theta = hash2(index, 10u) * 6.283185;",
    "    let phi = acos(2.0 * hash2(index, 11u) - 1.0);",
    "    let r = p.emitterRadius * pow(hash2(index, 12u), 0.333);",
    "    let spread = scatterOffset(index, p);",
    "    out.posX = r * sin(phi) * cos(theta) + spread.x;",
    "    out.posY = r * cos(phi) + spread.y;",
    "    out.posZ = r * sin(phi) * sin(theta) + spread.z;",
    "    out.velX = 0.0; out.velY = 0.0; out.velZ = 0.0;",
    "    out.age = 0.0;",
    "    out.lifetime = particleLifetime(index, p);",
    "    return out;",
    "}",
    "",
    "fn emitDisc(index: u32, p: SimParams) -> Particle {",
    "    var out: Particle;",
    "    let angle = hash2(index, 20u) * 6.283185;",
    "    let r = p.emitterRadius * sqrt(hash2(index, 21u));",
    "    let spread = scatterOffset(index, p);",
    "    out.posX = r * cos(angle) + spread.x;",
    "    out.posY = spread.y;",
    "    out.posZ = r * sin(angle) + spread.z;",
    "    out.velX = 0.0; out.velY = 0.0; out.velZ = 0.0;",
    "    out.age = 0.0;",
    "    out.lifetime = particleLifetime(index, p);",
    "    return out;",
    "}",
    "",
    "fn scatterOffset(index: u32, p: SimParams) -> vec3f {",
    "    let reach = p.emitterScatter * select(1.0, abs(p.emitterRadius), p.emitterRadius != 0.0);",
    "    return (vec3f(hash2(index, 31u), hash2(index, 32u), hash2(index, 33u)) - 0.5) * reach;",
    "}",
    "",
    "fn rotateEulerZYX(lx: f32, ly: f32, lz: f32, rx: f32, ry: f32, rz: f32) -> vec3<f32> {",
    "    let cx = cos(rx); let sx = sin(rx);",
    "    let cy = cos(ry); let sy = sin(ry);",
    "    let cz = cos(rz); let sz = sin(rz);",
    "    return vec3<f32>(",
    "        lx*(cy*cz) + ly*(sx*sy*cz - cx*sz) + lz*(cx*sy*cz + sx*sz),",
    "        lx*(cy*sz) + ly*(sx*sy*sz + cx*cz) + lz*(cx*sy*sz - sx*cz),",
    "        lx*(-sy)   + ly*(sx*cy)             + lz*(cx*cy)",
    "    );",
    "}",
    "",
    "fn emitSpiral(index: u32, p: SimParams) -> Particle {",
    "    var out: Particle;",
    "    let radius = hash2(index, 30u) * p.emitterRadius;",
    "    let arm = index % max(p.emitterArms, 1u);",
    "    let armAngle = f32(arm) * 3.14159265 / max(f32(p.emitterArms) / 2.0, 1.0);",
    "    let spiralAngle = armAngle + (radius / max(abs(p.emitterRadius), 0.0001)) * p.emitterWind;",
    "    let scatter = (hash2(index, 31u) - 0.5) * radius * p.emitterScatter;",
    "    let lx = cos(spiralAngle) * radius + scatter;",
    "    let ly = (hash2(index, 32u) - 0.5) * p.emitterRadius * 0.05;",
    "    let lz = sin(spiralAngle) * radius + (hash2(index, 33u) - 0.5) * radius * p.emitterScatter;",
    "    out.posX = lx;",
    "    out.posY = ly;",
    "    out.posZ = lz;",
    "    out.velX = 0.0; out.velY = 0.0; out.velZ = 0.0;",
    "    out.age = 0.0;",
    "    out.lifetime = particleLifetime(index, p);",
    "    return out;",
    "}",
    "",
    "fn emitParticle(index: u32, p: SimParams) -> Particle {",
    "    if (p.emitterKind == 1u) { return emitSphere(index, p); }",
    "    else if (p.emitterKind == 2u) { return emitDisc(index, p); }",
    "    else if (p.emitterKind == 3u) { return emitSpiral(index, p); }",
    "    return emitPoint(index, p);",
    "}",
    "",
    "fn particleLifetime(index: u32, p: SimParams) -> f32 {",
    "    let base = max(p.emitterLifetime, 0.001);",
    "    return base * (0.64 + hash2(index, 44u) * 0.92);",
    "}",
    "",
    "fn particleDelay(index: u32, p: SimParams) -> f32 {",
    "    let base = max(p.emitterLifetime, 0.001);",
    "    if (p.emitterOnce != 0u) {",
    "        return pow(hash2(index, 47u), 1.8) * max(0.08, base * 0.12);",
    "    }",
    "    var window = base;",
    "    if (p.emitterRate > 0.001) {",
    "        window = max(base * 0.35, f32(p.count) / p.emitterRate);",
    "    }",
    "    let wave = floor(hash2(index, 46u) * 5.0) / 5.0;",
    "    let jitter = pow(hash2(index, 47u), 2.2) * 0.18;",
    "    return min(window, (wave + jitter) * window);",
    "}",
    "",
    "fn particleEnvelope(t: f32) -> f32 {",
    "    let born = smoothstep(0.0, 0.11, t);",
    "    let spent = 1.0 - smoothstep(0.66, 1.0, t);",
    "    return born * spent;",
    "}",
    "",
    "fn makeDormant(index: u32, p: SimParams) -> Particle {",
    "    var out: Particle;",
    "    out.posX = 0.0; out.posY = 0.0; out.posZ = 0.0;",
    "    out.velX = 0.0; out.velY = 0.0; out.velZ = 0.0;",
    "    out.age = -particleDelay(index, p);",
    "    out.lifetime = particleLifetime(index, p);",
    "    return out;",
    "}",
    "",
    "fn makeFinished(index: u32) -> Particle {",
    "    var out: Particle;",
    "    out.posX = 0.0; out.posY = 0.0; out.posZ = 0.0;",
    "    out.velX = 0.0; out.velY = 0.0; out.velZ = 0.0;",
    "    out.age = -1.0;",
    "    out.lifetime = -1.0;",
    "    return out;",
    "}",
    "",
    "fn writeDormant(index: u32, p: Particle) {",
    "    particles[index] = p;",
    "    var rv: RenderVertex;",
    "    rv.posX = 0.0; rv.posY = 0.0; rv.posZ = 0.0;",
    "    rv.size = 0.0;",
    "    rv.r = 1.0; rv.g = 1.0; rv.b = 1.0; rv.a = 0.0;",
    "    renderData[index] = rv;",
    "}",
    "",
    "fn applyGravity(part: Particle, f: Force, dt: f32) -> vec3f {",
    "    return vec3f(f.dirX, f.dirY, f.dirZ) * f.strength * dt;",
    "}",
    "",
    "fn applyWind(part: Particle, f: Force, dt: f32) -> vec3f {",
    "    return vec3f(f.dirX, f.dirY, f.dirZ) * f.strength * dt;",
    "}",
    "",
    "fn applyTurbulence(part: Particle, f: Force, dt: f32, time: f32) -> vec3f {",
    "    let freq = f.frequency;",
    "    let nx = sin(part.posX * freq + time * 1.3) * cos(part.posZ * freq + time * 0.7);",
    "    let ny = sin(part.posY * freq + time * 0.9) * cos(part.posX * freq + time * 1.1);",
    "    let nz = sin(part.posZ * freq + time * 1.7) * cos(part.posY * freq + time * 0.5);",
    "    return vec3f(nx, ny, nz) * f.strength * dt;",
    "}",
    "",
    "fn applyOrbit(part: Particle, f: Force, dt: f32) -> vec3f {",
    "    let dx = part.posX;",
    "    let dz = part.posZ;",
    "    let dist = max(sqrt(dx * dx + dz * dz), 0.001);",
    "    return vec3f(-dz / dist, 0.0, dx / dist) * f.strength * dt;",
    "}",
    "",
    "fn applyDrag(part: Particle, f: Force, dt: f32) -> vec3f {",
    "    return vec3f(-part.velX, -part.velY, -part.velZ) * f.strength * dt;",
    "}",
    "",
    "fn applyRadial(part: Particle, f: Force, dt: f32) -> vec3f {",
    "    var dir = vec3f(part.posX, part.posY, part.posZ);",
    "    let bias = vec3f(f.dirX, f.dirY, f.dirZ);",
    "    let biasLen = length(bias);",
    "    if (biasLen > 0.001) {",
    "        dir = dir + normalize(bias) * max(length(dir), 1.0) * 0.35;",
    "    }",
    "    let dist = max(length(dir), 0.001);",
    "    return (dir / dist) * f.strength * dt;",
    "}",
    "",
    "@compute @workgroup_size(64)",
    "fn simulate(@builtin(global_invocation_id) id: vec3u) {",
    "    let i = id.x;",
    "    if (i >= params.count) { return; }",
    "",
    "    var p = particles[i];",
    "",
    "    if (p.age < 0.0) {",
    "        if (params.emitterOnce != 0u && p.lifetime < -0.5) {",
    "            writeDormant(i, p);",
    "            return;",
    "        }",
    "        if (p.lifetime <= 0.0) {",
    "            p = emitParticle(i, params);",
    "        } else {",
    "            p.age += params.deltaTime;",
    "            if (p.age < 0.0) {",
    "                writeDormant(i, p);",
    "                return;",
    "            }",
    "            p = emitParticle(i, params);",
    "        }",
    "    }",
    "",
    "    p.age += params.deltaTime;",
    "",
    "    if (p.lifetime > 0.0 && p.age >= p.lifetime) {",
    "        if (params.emitterOnce != 0u) {",
    "            p = makeFinished(i);",
    "            writeDormant(i, p);",
    "            return;",
    "        }",
    "        p = makeDormant(i, params);",
    "        p.age += params.deltaTime;",
    "        if (p.age < 0.0) {",
    "            writeDormant(i, p);",
    "            return;",
    "        }",
    "        p = emitParticle(i, params);",
    "    }",
    "",
    "    for (var fi = 0u; fi < params.forceCount; fi++) {",
    "        let f = forces[fi];",
    "        if (f.kind == 0u) { let dv = applyGravity(p, f, params.deltaTime); p.velX += dv.x; p.velY += dv.y; p.velZ += dv.z; }",
    "        else if (f.kind == 1u) { let dv = applyWind(p, f, params.deltaTime); p.velX += dv.x; p.velY += dv.y; p.velZ += dv.z; }",
    "        else if (f.kind == 2u) { let dv = applyTurbulence(p, f, params.deltaTime, params.totalTime); p.velX += dv.x; p.velY += dv.y; p.velZ += dv.z; }",
    "        else if (f.kind == 3u) { let dv = applyOrbit(p, f, params.deltaTime); p.velX += dv.x; p.velY += dv.y; p.velZ += dv.z; }",
    "        else if (f.kind == 4u) { let dv = applyDrag(p, f, params.deltaTime); p.velX += dv.x; p.velY += dv.y; p.velZ += dv.z; }",
    "        else if (f.kind == 5u) { let dv = applyRadial(p, f, params.deltaTime); p.velX += dv.x; p.velY += dv.y; p.velZ += dv.z; }",
    "    }",
    "",
    "    p.posX += p.velX * params.deltaTime;",
    "    p.posY += p.velY * params.deltaTime;",
    "    p.posZ += p.velZ * params.deltaTime;",
    "",
    "    if (params.bounds > 0.0 && length(vec3<f32>(p.posX, p.posY, p.posZ)) > params.bounds) {",
    "        if (params.emitterOnce != 0u) {",
    "            p = makeFinished(i);",
    "            writeDormant(i, p);",
    "            return;",
    "        }",
    "        p = emitParticle(i, params);",
    "    }",
    "",
    "    particles[i] = p;",
    "",
    "    let t = clamp(select(p.age / p.lifetime, 0.0, p.lifetime <= 0.0), 0.0, 1.0);",
    "    var rv: RenderVertex;",
    "    rv.posX = p.posX;",
    "    rv.posY = p.posY;",
    "    rv.posZ = p.posZ;",
    "    rv.size = mix(params.sizeStart, params.sizeEnd, t);",
    "    rv.r = mix(params.colorStartR, params.colorEndR, t);",
    "    rv.g = mix(params.colorStartG, params.colorEndG, t);",
    "    rv.b = mix(params.colorStartB, params.colorEndB, t);",
    "    rv.a = mix(params.opacityStart, params.opacityEnd, t) * particleEnvelope(t);",
    "    renderData[i] = rv;",
    "}",
  ].join("\n");

  var sceneParticleForceBuiltins = { gravity: 0, wind: 1, turbulence: 2, orbit: 3, drag: 4, radial: 5, eject: 5, outward: 5 };
  var sceneParticleForceAliases = Object.create(null);
  var sceneParticleForceHandlers: Record<string, any> = Object.create(null);
  var sceneParticleForceRegistryVersion = 0;

  function sceneParticleForceKindKey(value: any) {
    var key = typeof value === "string" ? value.trim().toLowerCase() : "";
    return key && /^[a-z][a-z0-9_-]*$/.test(key) ? key : "";
  }

  function sceneParticleForceKindCode(kind: any) {
    var key = sceneParticleForceKindKey(kind);
    if (Object.prototype.hasOwnProperty.call(sceneParticleForceBuiltins, key)) {
      return (sceneParticleForceBuiltins as Record<string, number>)[key];
    }
    if (Object.prototype.hasOwnProperty.call(sceneParticleForceAliases, key)) {
      return sceneParticleForceAliases[key];
    }
    if (kind) sceneParticleWarnOnce("unknown particle force kind " + JSON.stringify(kind) + " acts as gravity");
    return 0;
  }

  var sceneParticleWarnings: Record<string, boolean> = Object.create(null);

  function sceneParticleWarnOnce(message: string) {
    if (sceneParticleWarnings[message]) return;
    sceneParticleWarnings[message] = true;
    console.warn("[gosx] " + message);
  }

  var sceneParticleEmitterKinds: Record<string, number> = { point: 0, sphere: 1, disc: 2, spiral: 3 };

  function sceneParticleEmitterKindCode(kind: any): number {
    var code = sceneParticleEmitterKinds[kind || "point"];
    if (code === undefined) sceneParticleWarnOnce("unknown particle emitter kind " + JSON.stringify(kind) + " acts as point");
    return code || 0;
  }

  function registerSceneParticleForceKind(kind: any, targetKind: any) {
    var key = sceneParticleForceKindKey(kind);
    var target = sceneParticleForceKindKey(targetKind);
    if (!key) {
      return false;
    }
    var code;
    if (Object.prototype.hasOwnProperty.call(sceneParticleForceBuiltins, target)) {
      code = (sceneParticleForceBuiltins as Record<string, number>)[target];
    } else if (Object.prototype.hasOwnProperty.call(sceneParticleForceAliases, target)) {
      code = sceneParticleForceAliases[target];
    } else {
      return false;
    }
    sceneParticleForceAliases[key] = code;
    sceneParticleForceRegistryVersion += 1;
    return true;
  }

  function registerSceneParticleForce(kind: any, force: any) {
    var key = sceneParticleForceKindKey(kind);
    if (!key) {
      return false;
    }
    if (typeof force === "function") {
      sceneParticleForceHandlers[key] = force;
      sceneParticleForceRegistryVersion += 1;
      return true;
    }
    if (force && typeof force === "object") {
      var handler = typeof force.apply === "function" ? force.apply : (typeof force.update === "function" ? force.update : null);
      var aliasRegistered = false;
      if (typeof force.kind === "string") {
        aliasRegistered = registerSceneParticleForceKind(key, force.kind);
      }
      if (typeof force.kind === "string" && !aliasRegistered) {
        return false;
      }
      if (handler) {
        sceneParticleForceHandlers[key] = handler;
        sceneParticleForceRegistryVersion += 1;
        return true;
      }
      if (aliasRegistered) {
        return true;
      }
    }
    return false;
  }

  function unregisterSceneParticleForce(kind: any) {
    var key = sceneParticleForceKindKey(kind);
    var removed = false;
    if (Object.prototype.hasOwnProperty.call(sceneParticleForceAliases, key)) {
      delete sceneParticleForceAliases[key];
      removed = true;
    }
    if (Object.prototype.hasOwnProperty.call(sceneParticleForceHandlers, key)) {
      delete sceneParticleForceHandlers[key];
      removed = true;
    }
    if (removed) {
      sceneParticleForceRegistryVersion += 1;
    }
    return removed;
  }

  function listSceneParticleForces() {
    var keys = Object.keys(sceneParticleForceBuiltins)
      .concat(Object.keys(sceneParticleForceAliases))
      .concat(Object.keys(sceneParticleForceHandlers));
    return Array.from(new Set(keys)).sort().map(function(kind) {
      return {
        kind: kind,
        builtin: Object.prototype.hasOwnProperty.call(sceneParticleForceBuiltins, kind),
        alias: Object.prototype.hasOwnProperty.call(sceneParticleForceAliases, kind),
        handler: Object.prototype.hasOwnProperty.call(sceneParticleForceHandlers, kind),
      };
    });
  }

  function sceneParticleForceHandler(kind: any) {
    var key = sceneParticleForceKindKey(kind);
    return key && sceneParticleForceHandlers[key] || null;
  }

  function sceneApplyParticleForceHandler(handler: any, context: any) {
    var result = handler(context);
    if (!result) {
      return context.velocity;
    }
    if (Array.isArray(result) || (result && typeof result.length === "number")) {
      context.velocity.x += sceneNumber(result[0], 0);
      context.velocity.y += sceneNumber(result[1], 0);
      context.velocity.z += sceneNumber(result[2], 0);
      return context.velocity;
    }
    var nextVelocity = result.velocity && typeof result.velocity === "object" ? result.velocity : null;
    if (nextVelocity) {
      context.velocity.x = sceneNumber(nextVelocity.x, context.velocity.x);
      context.velocity.y = sceneNumber(nextVelocity.y, context.velocity.y);
      context.velocity.z = sceneNumber(nextVelocity.z, context.velocity.z);
      return context.velocity;
    }
    context.velocity.x += sceneNumber(Object.prototype.hasOwnProperty.call(result, "x") ? result.x : result.vx, 0);
    context.velocity.y += sceneNumber(Object.prototype.hasOwnProperty.call(result, "y") ? result.y : result.vy, 0);
    context.velocity.z += sceneNumber(Object.prototype.hasOwnProperty.call(result, "z") ? result.z : result.vz, 0);
    return context.velocity;
  }

  // --- SimParams Upload Helper ---

  var SCENE_COMPUTE_SIM_PARAMS_BUFFER = new ArrayBuffer(256);
  var SCENE_COMPUTE_SIM_PARAMS_VIEW = new DataView(SCENE_COMPUTE_SIM_PARAMS_BUFFER);

  function sceneComputeUploadSimParams(device: any, buffer: any, entry: any, deltaTime: any, totalTime: any) {
    var emitter = entry.emitter || {};
    var material = entry.material || {};
    var forces = entry.forces || [];

    var emitterKind = sceneParticleEmitterKindCode(emitter.kind);

    var colorStart = sceneColorRGBA(material.color || "#ffffff", [1, 1, 1, 1]);
    var colorEnd = sceneColorRGBA(material.colorEnd || material.color || "#ffffff", [1, 1, 1, 1]);

    var buf = SCENE_COMPUTE_SIM_PARAMS_BUFFER;
    var view = SCENE_COMPUTE_SIM_PARAMS_VIEW;
    var offset = 0;

    // SimParams layout (must match WGSL struct alignment):
    view.setFloat32(offset, deltaTime, true); offset += 4;            // deltaTime
    view.setFloat32(offset, totalTime, true); offset += 4;            // totalTime
    view.setUint32(offset, entry.count, true); offset += 4;           // count
    view.setUint32(offset, 0, true); offset += 4;                     // _pad0

    view.setUint32(offset, emitterKind, true); offset += 4;           // emitterKind
    view.setFloat32(offset, sceneNumber(emitter.x, 0), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.y, 0), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.z, 0), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.radius, 0), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.rate, 0), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.lifetime, 0), true); offset += 4;
    view.setUint32(offset, emitter.once === true ? 1 : 0, true); offset += 4;

    view.setUint32(offset, sceneNumber(emitter.arms, 2), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.wind, 0), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.scatter, 0), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.rotationX, 0), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.rotationY, 0), true); offset += 4;
    view.setFloat32(offset, sceneNumber(emitter.rotationZ, 0), true); offset += 4;
    view.setUint32(offset, 0, true); offset += 4;                     // _pad2

    // Material interpolation
    view.setFloat32(offset, sceneNumber(material.size, 1), true); offset += 4;
    view.setFloat32(offset, sceneNumber(material.sizeEnd, material.size || 1), true); offset += 4;
    view.setFloat32(offset, colorStart[0], true); offset += 4;
    view.setFloat32(offset, colorStart[1], true); offset += 4;
    view.setFloat32(offset, colorStart[2], true); offset += 4;
    view.setFloat32(offset, colorEnd[0], true); offset += 4;
    view.setFloat32(offset, colorEnd[1], true); offset += 4;
    view.setFloat32(offset, colorEnd[2], true); offset += 4;
    view.setFloat32(offset, sceneNumber(material.opacity, 1), true); offset += 4;
    view.setFloat32(offset, sceneNumber(material.opacityEnd, material.opacity || 1), true); offset += 4;

    // Force count
    view.setUint32(offset, forces.length, true); offset += 4;
    view.setFloat32(offset, sceneNumber(entry.bounds, 0), true); offset += 4;

    device.queue.writeBuffer(buffer, 0, buf, 0, 256);
  }

  var SCENE_COMPUTE_FORCE_SCRATCH = new ArrayBuffer(32);
  var SCENE_COMPUTE_FORCE_VIEW = new DataView(SCENE_COMPUTE_FORCE_SCRATCH);
  var SCENE_COMPUTE_FORCE_UPLOADS = new WeakMap<object, { buffer: ArrayBuffer; byteLen: number }>();

  function sceneComputeUploadForces(device: any, buffer: any, forces: any) {
    var byteLen = Math.max(32, forces.length * 32);
    if (SCENE_COMPUTE_FORCE_SCRATCH.byteLength < byteLen) {
      SCENE_COMPUTE_FORCE_SCRATCH = new ArrayBuffer(Math.max(byteLen, SCENE_COMPUTE_FORCE_SCRATCH.byteLength * 2));
      SCENE_COMPUTE_FORCE_VIEW = new DataView(SCENE_COMPUTE_FORCE_SCRATCH);
    }
    var buf = SCENE_COMPUTE_FORCE_SCRATCH;
    var view = SCENE_COMPUTE_FORCE_VIEW;
    for (var i = 0; i < forces.length; i++) {
      var f = forces[i];
      var off = i * 32;
      view.setUint32(off, sceneParticleForceKindCode(f && f.kind), true);
      view.setFloat32(off + 4, sceneNumber(f.strength, 0), true);
      view.setFloat32(off + 8, sceneNumber(f.x, 0), true);
      view.setFloat32(off + 12, sceneNumber(f.y, 0), true);
      view.setFloat32(off + 16, sceneNumber(f.z, 0), true);
      view.setFloat32(off + 20, sceneNumber(f.frequency, 1), true);
      view.setUint32(off + 24, 0, true);
      view.setUint32(off + 28, 0, true);
    }
    var previous = SCENE_COMPUTE_FORCE_UPLOADS.get(buffer);
    var unchanged = !!previous && previous.byteLen === byteLen;
    if (unchanged && previous) {
      var before = new Uint8Array(previous.buffer, 0, byteLen);
      var now = new Uint8Array(buf, 0, byteLen);
      for (var b = 0; b < byteLen; b++) if (before[b] !== now[b]) { unchanged = false; break; }
    }
    if (unchanged) return;
    if (!previous || previous.buffer.byteLength < byteLen) {
      previous = { buffer: new ArrayBuffer(Math.max(byteLen, previous ? previous.buffer.byteLength * 2 : 32)), byteLen: 0 };
      SCENE_COMPUTE_FORCE_UPLOADS.set(buffer, previous);
    }
    new Uint8Array(previous.buffer, 0, byteLen).set(new Uint8Array(buf, 0, byteLen));
    previous.byteLen = byteLen;
    device.queue.writeBuffer(buffer, 0, buf, 0, byteLen);
  }

  // --- GPU Compute Particle System ---

  // -------------------------------------------------------------------------
  // Per-object pipeline validation
  // -------------------------------------------------------------------------
  //
  // WHY THERE IS NO pushErrorScope HERE ANY MORE.
  //
  // pushErrorScope / popErrorScope operate on ONE stack owned by the DEVICE.
  // gosx built pipelines from six overlapping asynchronous sites (authored
  // points, authored particle render, Selena custom post, compute payload
  // kernel, compute builtin kernel, GPU cull kernel) and popped from each
  // build's own .then / .catch -- that is, in SETTLE order, while the stack is
  // LIFO. Two builds that overlap therefore SWAP results: the first to settle
  // pops the last pusher's scope.
  //
  // Measured in Firefox against the live m31labs.dev homepage: four authored
  // points shader modules reported zero compilation messages and their
  // createRenderPipelineAsync RESOLVED, yet each was marked failed, because it
  // popped the scope belonging to a compute kernel the driver had genuinely
  // rejected. A real error in module A silently disabled feature B while B's
  // own diagnostics read perfectly healthy. 18 of 19 point layers lost their
  // authored material to an error that was not theirs.
  //
  // The per-object signals have no such failure mode, and measurement showed
  // them to be strictly STRONGER than the scope, not weaker:
  //
  //   case                  create*PipelineAsync   error scope        getCompilationInfo
  //   invalid WGSL          rejected               "Parsing error"    error + line number
  //   wrong entry point     rejected               null               clean
  //   bad vertex layout     rejected               null               clean
  //   valid                 resolved               null               clean
  //
  // The scope caught nothing the promise missed; it was BLIND to both
  // pipeline-validation failures (per spec an async pipeline creation failure
  // rejects the promise and generates no device error); and for the one case
  // it did see it produced a vaguer message than getCompilationInfo.
  //
  // So: the promise rejection is the VERDICT, and getCompilationInfo is the
  // per-object second opinion and the source of readable diagnostics. Both are
  // keyed to the object they describe and cannot be cross-attributed.
  //
  // The only error scopes left in the renderer are the per-frame validation
  // scope and the ensureFBOs allocation scope in 16a-scene-webgpu.js. Those
  // two are safe because each is pushed and popped without any other push in
  // between: ensureFBOs pops in the same synchronous block it pushed in, and
  // the frame scope is guarded against re-entry by pendingWebGPUErrorScope.
  // Do not add a third.

  // sceneShaderModuleError resolves to the first compilation ERROR
  // reported by any of the given shader modules, or null. Never rejects and
  // never reports an error it cannot attribute: a module that does not
  // implement getCompilationInfo simply contributes nothing.
  function sceneShaderModuleError(modules: any) {
    var pending = [];
    for (var i = 0; i < modules.length; i++) {
      var mod = modules[i];
      if (!mod || typeof mod.getCompilationInfo !== "function") continue;
      try {
        var info = mod.getCompilationInfo();
        if (info && typeof info.then === "function") pending.push(info);
      } catch (_err) {
        // getCompilationInfo is optional in older implementations.
      }
    }
    if (pending.length === 0) return Promise.resolve(null);
    return Promise.all(pending).then(function(infos) {
      for (var i = 0; i < infos.length; i++) {
        var messages = (infos[i] && infos[i].messages) ? infos[i].messages : [];
        for (var j = 0; j < messages.length; j++) {
          var message = messages[j];
          if (!message || String(message.type) !== "error") continue;
          return "L" + (message.lineNum || 0) + ": " + String(message.message || "").slice(0, 160);
        }
      }
      return null;
    }).catch(function(): any { return null; });
  }

  // sceneComputeTruth reaches the render-truth publisher (15a) across chunk
  // boundaries. 16b ships in bootstrap.js, bootstrap-lite.js AND the WebGPU
  // feature chunk; only the first two also carry 15a, so the global is the
  // only universal link.
  function sceneComputeTruth() {
    if (typeof window === "undefined" || !window) return null;
    return window.__gosx_scene3d_render_truth_api || null;
  }

  // sceneReportPipelineFailure publishes a rejected pipeline to render
  // truth so an authored kernel the driver refused is a counter read rather
  // than a console.warn nobody was watching.
  function sceneReportPipelineFailure(stage: any, id: any, reason: any) {
    var truth = sceneComputeTruth();
    if (truth && typeof truth.pipelineFailure === "function") {
      truth.pipelineFailure(stage, id, reason);
    }
  }

  function sceneCompileComputePipeline(device: any, built: any, onOk: any, onErr: any) {
    return device.createComputePipelineAsync(built.descriptor).then(function(pipeline: any) {
      return sceneShaderModuleError([built.module]).then(function(compileErr: any) {
        return compileErr ? onErr(compileErr) : onOk(pipeline);
      });
    }).catch(function(err: any) {
      return sceneShaderModuleError([built.module]).then(function(compileErr: any) {
        return onErr(compileErr || err);
      });
    });
  }

  const sceneComputeBuiltinCache = new WeakMap<any, any>();

  function sceneComputeBuiltinEntry(device: any) {
    if (!device) return null;
    const key = device.__gosxRawDevice || device;
    let cached = sceneComputeBuiltinCache.get(key);
    if (cached) return cached;
    const bindGroupLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });
    cached = { bindGroupLayout, pipelineLayout, pipeline: null as any, error: null as any, promise: null as any };
    sceneComputeBuiltinCache.set(key, cached);
    return cached;
  }

  function sceneWarmupComputeParticleBuiltin(device: any) {
    const cached = sceneComputeBuiltinEntry(device);
    if (!cached) return Promise.resolve(null);
    if (cached.pipeline || cached.error) return Promise.resolve(cached);
    if (cached.promise) return cached.promise;
    const mod = device.createShaderModule({ label: "compute-particle-builtin", code: SCENE_COMPUTE_PARTICLE_SOURCE });
    const guard = device.__gosxPipelineGuard;
    if (guard) { guard.pending++; guard.created++; }
    let settled = false;
    const finishGuard = () => {
      if (settled || !guard) return;
      settled = true;
      guard.pending--;
      if (!guard.pending && typeof guard.changed === "function") guard.changed();
    };
    cached.promise = sceneCompileComputePipeline(device, {
      module: mod,
      descriptor: { layout: cached.pipelineLayout, compute: { module: mod, entryPoint: "simulate" } },
    }, function(pipeline: any) {
      cached.pipeline = pipeline;
      finishGuard();
      return cached;
    }, function(reason: any) {
      cached.error = reason;
      finishGuard();
      return cached;
    });
    return cached.promise;
  }

  function createSceneComputeParticleSystem(device: any, entry: any) {
    var count = entry.count || 0;
    if (count <= 0) return null;

    var particleBuffer = device.createBuffer({
      size: count * 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    var renderBuffer = device.createBuffer({
      size: count * 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX,
    });
    var paramsBuffer = device.createBuffer({
      size: 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    var forceCount = (entry.forces || []).length;
    var forceBuffer = device.createBuffer({
      size: Math.max(32, forceCount * 32),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    // Initialize all particle ages to -1 (triggers first-frame emission in shader).
    var initData = new Float32Array(count * 8);
    for (var i = 0; i < count; i++) {
      initData[i * 8 + 6] = -1.0;
    }
    device.queue.writeBuffer(particleBuffer, 0, initData);

    // Upload static force data.
    sceneComputeUploadForces(device, forceBuffer, entry.forces || []);

    // Compile compute pipeline (async, sharing invariant builtin per device).
    var computePipeline: any = null;
    var bindGroup: any = null;
    var ready = false;
    var disposed = false;
    var payloadKernelFailed = false;

    var builtinShared = sceneComputeBuiltinEntry(device);
    var bindGroupLayout = builtinShared.bindGroupLayout;
    var pipelineLayout = builtinShared.pipelineLayout;

    function markComputePipelineReady(pipeline: any) {
      if (disposed) return;
      computePipeline = pipeline;
      bindGroup = device.createBindGroup({
        layout: bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: particleBuffer } },
          { binding: 1, resource: { buffer: renderBuffer } },
          { binding: 2, resource: { buffer: paramsBuffer } },
          { binding: 3, resource: { buffer: forceBuffer } },
        ],
      });
      ready = true;
    }

    var payloadWGSL = (typeof entry.computeWGSL === "string" && entry.computeWGSL.trim()) ? entry.computeWGSL : null;
    var payloadEntry = (typeof entry.computeEntry === "string" && entry.computeEntry.trim()) ? entry.computeEntry : "simulate";
    var systemID = (entry && typeof entry.id === "string") ? entry.id : "";

    function buildPipelineFromSource(wgslSource: any, entryPoint: any, label: any) {
      var mod = device.createShaderModule({ label: label, code: wgslSource });
      return {
        module: mod,
        descriptor: { layout: pipelineLayout, compute: { module: mod, entryPoint: entryPoint } },
      };
    }

    function buildBuiltinPipeline() {
      if (disposed) return;
      if (builtinShared.pipeline) {
        markComputePipelineReady(builtinShared.pipeline);
        return;
      }
      if (builtinShared.promise) {
        builtinShared.promise.then(function(res: any) {
          if (disposed || !res) return;
          if (res.pipeline) markComputePipelineReady(res.pipeline);
          else if (res.error) sceneReportPipelineFailure("compute-builtin", systemID, res.error);
        });
        return;
      }
      var built = buildPipelineFromSource(SCENE_COMPUTE_PARTICLE_SOURCE, "simulate", "compute-particle-builtin");
      builtinShared.promise = sceneCompileComputePipeline(device, built, function(pipeline: any) {
        builtinShared.pipeline = pipeline;
        markComputePipelineReady(pipeline);
        return builtinShared;
      }, function(reason: any) {
        builtinShared.error = reason;
        if (!disposed) {
          console.warn("[gosx] Compute particle builtin pipeline failed:", reason);
          sceneReportPipelineFailure("compute-builtin", systemID, reason);
        }
        return builtinShared;
      });
    }

    function failPayloadKernel(reason: any) {
      sceneReportPipelineFailure("compute-payload", systemID, reason);
      if (!payloadKernelFailed) {
        payloadKernelFailed = true;
        console.warn("[gosx] Compute particle payload kernel failed for system '" + systemID + "'; falling back to builtin.", reason);
      }
      buildBuiltinPipeline();
    }

    function tryBuildPayloadPipelineAsync() {
      if (disposed) return;
      var built = buildPipelineFromSource(payloadWGSL, payloadEntry, "compute-particle-payload");
      sceneCompileComputePipeline(device, built, markComputePipelineReady, function(reason: any) {
        if (!disposed) failPayloadKernel(reason);
      });
    }

    if (payloadWGSL) {
      tryBuildPayloadPipelineAsync();
    } else {
      buildBuiltinPipeline();
    }

    return {
      count: count,
      renderBuffer: renderBuffer,
      entry: entry,
      isReady: function() {
        return ready;
      },

      update: function(device: any, encoder: any, deltaTime: any, totalTime: any) {
        if (!ready) return;

        sceneComputeUploadSimParams(device, paramsBuffer, entry, deltaTime, totalTime);

        var pass = encoder.beginComputePass({ label: "gosx-compute-particles" });
        pass.setPipeline(computePipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(Math.ceil(count / 64));
        pass.end();
      },

      dispose: function() {
        disposed = true;
        particleBuffer.destroy();
        renderBuffer.destroy();
        paramsBuffer.destroy();
        forceBuffer.destroy();
        computePipeline = null;
        bindGroup = null;
        ready = false;
      },
    };
  }

  // --- CPU Fallback Particle System ---
  // Mirrors the WGSL compute shader logic in plain JS for WebGL2 environments.
  // Produces positions/sizes/colors arrays compatible with drawPointsEntries.

  function createSceneCPUParticleSystem(entry: any) {
    var count = Math.min(entry.count || 0, 10000);
    if (count <= 0) return null;
    if (entry.count > count) sceneParticleWarnOnce("computeParticles without WebGPU simulate at most 10000 particles; " + entry.count + " asked");

    // Particle state: same 8-float layout as GPU (posXYZ, velXYZ, age, lifetime).
    var particles = new Float32Array(count * 8);

    // Output arrays for the Points renderer.
    var positions = new Float32Array(count * 3);
    var sizes = new Float32Array(count);
    var colors = new Float32Array(count * 3);
    var opacities = new Float32Array(count);

    // Initialize ages to -1 (uninitialized marker).
    for (var i = 0; i < count; i++) {
      particles[i * 8 + 6] = -1.0;
    }

    // Deterministic hash RNG (same as WGSL).
    function hash(seed: any) {
      var s = seed >>> 0;
      s = s ^ (s >>> 16);
      s = Math.imul(s, 0x45d9f3b) >>> 0;
      s = s ^ (s >>> 16);
      s = Math.imul(s, 0x45d9f3b) >>> 0;
      s = s ^ (s >>> 16);
      return (s >>> 0) / 0xffffffff;
    }

    function hash2(a: any, b: any) {
      return hash(Math.imul(a >>> 0, 1597334677) + Math.imul(b >>> 0, 3812015801));
    }


    function currentEmitterConfig() {
      var emitter = entry && entry.emitter && typeof entry.emitter === "object" ? entry.emitter : {};
      // NOTE: emit in LOCAL space (origin-centered, no rotation). The compute
      // particle render bridge sets x/y/z/rotation/spin on the rendered Points
      // entry so the model matrix applies position + rotation + spin at draw time.
      // This matches how static Points work and gives us free galaxy spin.
      return {
        kind: sceneParticleEmitterKindCode(emitter.kind),
        x: 0,
        y: 0,
        z: 0,
        radius: sceneNumber(emitter.radius, 0),
        lifetime: sceneNumber(emitter.lifetime, 0),
        arms: Math.max(1, Math.floor(sceneNumber(emitter.arms, 2))),
        wind: sceneNumber(emitter.wind, 0),
        scatter: sceneNumber(emitter.scatter, 0),
        bounds: sceneNumber(entry && entry.bounds, 0),
        once: emitter.once === true,
      };
    }

    function currentMaterialConfig() {
      var material = entry && entry.material && typeof entry.material === "object" ? entry.material : {};
      return {
        colorStart: sceneColorRGBA(material.color || "#ffffff", [1, 1, 1, 1]),
        colorEnd: sceneColorRGBA(material.colorEnd || material.color || "#ffffff", [1, 1, 1, 1]),
        sizeStart: sceneNumber(material.size, 1),
        sizeEnd: sceneNumber(material.sizeEnd, material.size || 1),
        opacityStart: sceneNumber(material.opacity, 1),
        opacityEnd: sceneNumber(material.opacityEnd, material.opacity || 1),
      };
    }

    function currentForces() {
      return Array.isArray(entry && entry.forces) ? entry.forces : [];
    }

    function particleLifetime(index: any, emitterConfig: any) {
      var base = Math.max(sceneNumber(emitterConfig.lifetime, 0), 0.001);
      return base * (0.64 + hash2(index, 44) * 0.92);
    }

    function particleDelay(index: any, emitterConfig: any) {
      var base = Math.max(sceneNumber(emitterConfig.lifetime, 0), 0.001);
      if (emitterConfig.once) {
        return Math.pow(hash2(index, 47), 1.8) * Math.max(0.08, base * 0.12);
      }
      var rate = sceneNumber(entry && entry.emitter && entry.emitter.rate, 0);
      var windowSeconds = base;
      if (rate > 0.001) {
        windowSeconds = Math.max(base * 0.35, count / rate);
      }
      var wave = Math.floor(hash2(index, 46) * 5) / 5;
      var jitter = Math.pow(hash2(index, 47), 2.2) * 0.18;
      return Math.min(windowSeconds, (wave + jitter) * windowSeconds);
    }

    function smoothstep(edge0: any, edge1: any, x: any) {
      var t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
      return t * t * (3 - 2 * t);
    }

    function particleEnvelope(t: any) {
      return smoothstep(0, 0.11, t) * (1 - smoothstep(0.66, 1, t));
    }

    function makeDormant(index: any, base: any, emitterConfig: any) {
      var p = particles; p[base] = p[base + 1] = p[base + 2] = p[base + 3] = p[base + 4] = p[base + 5] = 0;
      p[base + 6] = -particleDelay(index, emitterConfig); p[base + 7] = particleLifetime(index, emitterConfig);
    }

    function makeFinished(base: any) {
      var p = particles; p[base] = p[base + 1] = p[base + 2] = p[base + 3] = p[base + 4] = p[base + 5] = 0;
      p[base + 6] = p[base + 7] = -1;
    }

    function writeDormantOutput(index: any) {
      var pbase = index * 3;
      positions[pbase] = positions[pbase + 1] = positions[pbase + 2] = sizes[index] = opacities[index] = 0;
      colors[pbase] = colors[pbase + 1] = colors[pbase + 2] = 1;
    }

    function emitParticle(index: any, base: any, emitterConfig: any) {
      var p = particles;
      var reach = emitterConfig.scatter * (emitterConfig.radius !== 0 ? Math.abs(emitterConfig.radius) : 1);
      var sx = (hash2(index, 31) - 0.5) * reach, sy = (hash2(index, 32) - 0.5) * reach, sz = (hash2(index, 33) - 0.5) * reach;
      switch (emitterConfig.kind) {
        case 1: {
          var theta = hash2(index, 10) * 6.283185, phi = Math.acos(2.0 * hash2(index, 11) - 1.0);
          var r = emitterConfig.radius * Math.pow(hash2(index, 12), 0.333);
          p[base] = r * Math.sin(phi) * Math.cos(theta) + sx; p[base + 1] = r * Math.cos(phi) + sy; p[base + 2] = r * Math.sin(phi) * Math.sin(theta) + sz;
          p[base + 3] = p[base + 4] = p[base + 5] = 0;
          break;
        }
        case 2: {
          var angle = hash2(index, 20) * 6.283185, dr = emitterConfig.radius * Math.sqrt(hash2(index, 21));
          p[base] = dr * Math.cos(angle) + sx; p[base + 1] = sy; p[base + 2] = dr * Math.sin(angle) + sz; p[base + 3] = p[base + 4] = p[base + 5] = 0;
          break;
        }
        case 3: {
          var radius = hash2(index, 30) * emitterConfig.radius, arm = index % emitterConfig.arms;
          var armAngle = arm * 3.14159265 / Math.max(emitterConfig.arms / 2, 1);
          var spiralAngle = armAngle + (radius / Math.max(emitterConfig.radius, 0.001)) * emitterConfig.wind;
          var scatter = (hash2(index, 31) - 0.5) * radius * emitterConfig.scatter;
          p[base] = Math.cos(spiralAngle) * radius + scatter;
          p[base + 1] = (hash2(index, 32) - 0.5) * emitterConfig.radius * 0.05;
          p[base + 2] = Math.sin(spiralAngle) * radius + (hash2(index, 33) - 0.5) * radius * emitterConfig.scatter;
          p[base + 3] = p[base + 4] = p[base + 5] = 0;
          break;
        }
        default: {
          p[base] = sx; p[base + 1] = sy; p[base + 2] = sz;
          p[base + 3] = (hash2(index, 0) - 0.5) * 0.1; p[base + 4] = (hash2(index, 1) - 0.5) * 0.1; p[base + 5] = (hash2(index, 2) - 0.5) * 0.1;
          break;
        }
      }
      p[base + 6] = 0.0; p[base + 7] = particleLifetime(index, emitterConfig);
    }

    return {
      count: count,
      positions: positions,
      sizes: sizes,
      colors: colors,
      opacities: opacities,
      entry: entry,

      update: function(deltaTime: any, totalTime: any) {
        var emitterConfig = currentEmitterConfig();
        var materialConfig = currentMaterialConfig();
        var forces = currentForces();
        var customForceContext = null;
        for (var i = 0; i < count; i++) {
          var base = i * 8;
          var posX = particles[base];
          var posY = particles[base + 1];
          var posZ = particles[base + 2];
          var velX = particles[base + 3];
          var velY = particles[base + 4];
          var velZ = particles[base + 5];
          var age = particles[base + 6];
          var lifetime = particles[base + 7];

          if (age < 0) {
            if (emitterConfig.once && lifetime < -0.5) {
              writeDormantOutput(i);
              continue;
            }
            if (lifetime <= 0) {
              emitParticle(i, base, emitterConfig);
            } else {
              particles[base + 6] += deltaTime;
              if (particles[base + 6] < 0) {
                writeDormantOutput(i);
                continue;
              }
              emitParticle(i, base, emitterConfig);
            }
            posX = particles[base];
            posY = particles[base + 1];
            posZ = particles[base + 2];
            velX = particles[base + 3];
            velY = particles[base + 4];
            velZ = particles[base + 5];
            age = particles[base + 6];
            lifetime = particles[base + 7];
          }

          age += deltaTime;

          if (lifetime > 0 && age >= lifetime) {
            if (emitterConfig.once) {
              makeFinished(base);
              writeDormantOutput(i);
              continue;
            }
            makeDormant(i, base, emitterConfig);
            particles[base + 6] += deltaTime;
            if (particles[base + 6] < 0) {
              writeDormantOutput(i);
              continue;
            }
            emitParticle(i, base, emitterConfig);
            posX = particles[base];
            posY = particles[base + 1];
            posZ = particles[base + 2];
            velX = particles[base + 3];
            velY = particles[base + 4];
            velZ = particles[base + 5];
            age = particles[base + 6];
            lifetime = particles[base + 7];
          }

          for (var fi = 0; fi < forces.length; fi++) {
            var f = forces[fi], handler = sceneParticleForceHandler(f && f.kind);
            if (handler) {
              if (!customForceContext) {
                customForceContext = {
                  index: 0, deltaTime: 0, totalTime: 0, age: 0, lifetime: 0, force: null,
                  position: { x: 0, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 },
                };
              }
              customForceContext.index = i;
              customForceContext.deltaTime = deltaTime;
              customForceContext.totalTime = totalTime;
              customForceContext.age = age;
              customForceContext.lifetime = lifetime;
              customForceContext.force = f;
              customForceContext.position.x = posX;
              customForceContext.position.y = posY;
              customForceContext.position.z = posZ;
              customForceContext.velocity.x = velX;
              customForceContext.velocity.y = velY;
              customForceContext.velocity.z = velZ;
              var customVelocity = sceneApplyParticleForceHandler(handler, customForceContext);
              velX = customVelocity.x; velY = customVelocity.y; velZ = customVelocity.z;
              continue;
            }
            var fKind = sceneParticleForceKindCode(f && f.kind), strDt = sceneNumber(f.strength, 0) * deltaTime;
            var fx = sceneNumber(f.x, 0), fy = sceneNumber(f.y, 0), fz = sceneNumber(f.z, 0), freq = sceneNumber(f.frequency, 1);
            switch (fKind) {
              case 0:
              case 1: velX += fx * strDt; velY += fy * strDt; velZ += fz * strDt; break;
              case 2:
                velX += Math.sin(posX * freq + totalTime * 1.3) * Math.cos(posZ * freq + totalTime * 0.7) * strDt;
                velY += Math.sin(posY * freq + totalTime * 0.9) * Math.cos(posX * freq + totalTime * 1.1) * strDt;
                velZ += Math.sin(posZ * freq + totalTime * 1.7) * Math.cos(posY * freq + totalTime * 0.5) * strDt;
                break;
              case 3: { var dist = Math.max(Math.sqrt(posX * posX + posZ * posZ), 0.001); velX += (-posZ / dist) * strDt; velZ += (posX / dist) * strDt; break; }
              case 4: velX += -velX * strDt; velY += -velY * strDt; velZ += -velZ * strDt; break;
              case 5: {
                var rx = posX, ry = posY, rz = posZ, bLen = Math.sqrt(fx * fx + fy * fy + fz * fz);
                if (bLen > 0.001) { var rl = Math.max(Math.sqrt(rx * rx + ry * ry + rz * rz), 1) * 0.35 / bLen; rx += fx * rl; ry += fy * rl; rz += fz * rl; }
                var rdist = Math.max(Math.sqrt(rx * rx + ry * ry + rz * rz), 0.001);
                velX += (rx / rdist) * strDt; velY += (ry / rdist) * strDt; velZ += (rz / rdist) * strDt;
                break;
              }
            }
          }

          posX += velX * deltaTime; posY += velY * deltaTime; posZ += velZ * deltaTime;
          if (emitterConfig.bounds > 0 && (posX * posX + posY * posY + posZ * posZ) > emitterConfig.bounds * emitterConfig.bounds) {
            if (emitterConfig.once) { makeFinished(base); writeDormantOutput(i); continue; }
            // A looping particle that leaves the bound starts again.
            emitParticle(i, base, emitterConfig);
            posX = particles[base]; posY = particles[base + 1]; posZ = particles[base + 2];
            velX = particles[base + 3]; velY = particles[base + 4]; velZ = particles[base + 5];
            age = particles[base + 6]; lifetime = particles[base + 7];
          }
          particles[base] = posX; particles[base + 1] = posY; particles[base + 2] = posZ;
          particles[base + 3] = velX; particles[base + 4] = velY; particles[base + 5] = velZ;
          particles[base + 6] = age; particles[base + 7] = lifetime;
          var t = lifetime > 0 ? Math.min(1, Math.max(0, age / lifetime)) : 0;
          positions[i * 3] = posX; positions[i * 3 + 1] = posY; positions[i * 3 + 2] = posZ;
          sizes[i] = materialConfig.sizeStart + (materialConfig.sizeEnd - materialConfig.sizeStart) * t;
          colors[i * 3] = materialConfig.colorStart[0] + (materialConfig.colorEnd[0] - materialConfig.colorStart[0]) * t;
          colors[i * 3 + 1] = materialConfig.colorStart[1] + (materialConfig.colorEnd[1] - materialConfig.colorStart[1]) * t;
          colors[i * 3 + 2] = materialConfig.colorStart[2] + (materialConfig.colorEnd[2] - materialConfig.colorStart[2]) * t;
          opacities[i] = (materialConfig.opacityStart + (materialConfig.opacityEnd - materialConfig.opacityStart) * t) * particleEnvelope(t);
        }
      },

      dispose: function() {
        particles = null;
        positions = null;
        sizes = null;
        colors = null;
        opacities = null;
      },
    };
  }

  // --- Factory ---
  // Creates either a GPU compute system (when WebGPU device is available) or
  // a CPU fallback that feeds into the existing Points/WebGL2 renderer.

  function createSceneParticleSystem(device: any, entry: any) {
    if (device) {
      return createSceneComputeParticleSystem(device, entry);
    }
    return createSceneCPUParticleSystem(entry);
  }

  function sceneComputeSystemSignature(entry: any) {
    var emitter = entry && entry.emitter && typeof entry.emitter === "object" ? entry.emitter : {};
    return JSON.stringify({
      count: Math.max(0, Math.floor(sceneNumber(entry && entry.count, 0))),
      emitter: {
        kind: String(emitter.kind || ""),
        radius: sceneNumber(emitter.radius, 0),
        rate: sceneNumber(emitter.rate, 0),
        lifetime: sceneNumber(emitter.lifetime, 0),
        arms: Math.max(1, Math.floor(sceneNumber(emitter.arms, 2))),
        wind: sceneNumber(emitter.wind, 0),
        scatter: sceneNumber(emitter.scatter, 0),
        bounds: sceneNumber(entry && entry.bounds, 0),
        once: emitter.once === true,
      },
      forces: Array.isArray(entry && entry.forces) ? entry.forces : [],
      forceRegistryVersion: sceneParticleForceRegistryVersion,
      // Include payload kernel identity so a changed kernel triggers recreation.
      computeWGSL: (typeof entry.computeWGSL === "string") ? entry.computeWGSL : "",
      computeEntry: (typeof entry.computeEntry === "string") ? entry.computeEntry : "",
    });
  }

  // -----------------------------------------------------------------------
  // GPU Instanced Cull System
  // -----------------------------------------------------------------------
  // Creates the per-InstancedMesh GPU buffers, bind group, and compute
  // pipeline for frustum culling. Mirrors the native render/bundle/cull.go
  // architecture: inputBuf (matrices or InstanceRecords) → compute → outputBuf +
  // drawArgsBuf (indirect draw args). Matrix buffers hold exactly the live
  // count. Custom record buffers keep their growth space.
  //
  // CRITICAL (D3): not-ready → DRAW-ALL (the 6-buffer direct pass.draw path),
  // NOT skip. Skipping produces invisible instances. The caller (draw site in
  // 16a) checks isReady() before branching — this system's update() is a
  // no-op when not ready.
  //
  // CRITICAL (Risk #1 guard): drawArgsBuf is reset EVERY frame BEFORE the
  // compute dispatch — writeBuffer([vertexCount,0,0,0]) clears instanceCount
  // so each frame starts from zero visible. Omitting this causes instanceCount
  // to accumulate across frames.
  //
  // Binding contract (mirrors native cull.go:33-36):
  //   @group(0) @binding(0) — CullUniforms (uniform, 112B)
  //   @group(0) @binding(1) — input records, or binding 4 for tightly packed matrices
  //   @group(0) @binding(2) — visible records, or binding 5 for tightly packed matrices
  //   @group(0) @binding(3) — drawArgs [u32; 4] (storage+indirect)

  var INSTANCED_CULL_RECORD_STRIDE = 80; // mat4(64) + pickData uint32x4(16)
  var INSTANCED_CULL_UNIFORM_SIZE  = 112; // planes(96) + vertexCount(4) + radius(4) + instanceCount(4) + pad(4)

  // Generated from kernels/instanced-cull.elio for both renderers. The live
  // count guard excludes spare buffer capacity; the Frobenius radius bound
  // keeps scaled and sheared instances visible at the frustum boundary.

  // Kept under its public name for compatibility; now returns the Frobenius
  // bound required for non-orthogonal (sheared) columns.
  function sceneInstanceColumnScale(transforms: any, base: any) {
    if (!transforms || base < 0 || base + 11 >= transforms.length) return 0;
    var x0 = transforms[base + 0], y0 = transforms[base + 1], z0 = transforms[base + 2];
    var x1 = transforms[base + 4], y1 = transforms[base + 5], z1 = transforms[base + 6];
    var x2 = transforms[base + 8], y2 = transforms[base + 9], z2 = transforms[base + 10];
    return Math.sqrt(x0*x0 + y0*y0 + z0*z0 + x1*x1 + y1*y1 + z1*z1 + x2*x2 + y2*y2 + z2*z2);
  }

  // sceneInstanceCullRadius scales one base radius by one instance transform.
  // A scale of zero or less keeps the base radius, so a degenerate transform
  // never collapses the sphere to nothing.
  function sceneInstanceCullRadius(baseRadius: any, transforms: any, base: any) {
    var scale = sceneInstanceColumnScale(transforms, base);
    if (!(scale > 0)) return baseRadius;
    return baseRadius * scale;
  }

  // sceneInstancedMaxTransformScale returns the largest per-instance scale in a
  // packed mat4 array. An author-supplied cull kernel may ignore scale
  // entirely, so the JS side inflates the uniform radius by this bound. The
  // result over-includes instances, which keeps the image right; it never
  // drops one.
  function sceneInstancedMaxTransformScale(transforms: any, count: any) {
    if (!transforms || !(count > 0)) return 1;
    var limit = Math.min(count, Math.floor(transforms.length / 16));
    var max = 0;
    for (var i = 0; i < limit; i++) {
      var scale = sceneInstanceColumnScale(transforms, i * 16);
      if (scale > max) max = scale;
    }
    return max > 0 ? max : 1;
  }

  // Hash all 32 bits of each transform component. Four independent word lanes
  // let the CPU overlap multiplies. Rotate first so neighboring float exponents
  // and sign changes do not cancel at the same bit position across matrices.
  function sceneInstanceTransformFingerprint(transforms: any, count: any) {
    if (!transforms || !(count > 0)) return "0:0:0:0:0";
    var limit = Math.min(count * 16, transforms.length);
    var view = _sceneFingerprintView(transforms, limit);
    var h0 = 2166136261, h1 = 2166136261, h2 = 2166136261, h3 = 2166136261;
    var i = 0;
    for (; i + 3 < limit; i += 4) {
      h0 ^= view[i];     h0 = Math.imul(h0 << 13 | h0 >>> 19, 16777619);
      h1 ^= view[i + 1]; h1 = Math.imul(h1 << 13 | h1 >>> 19, 16777619);
      h2 ^= view[i + 2]; h2 = Math.imul(h2 << 13 | h2 >>> 19, 16777619);
      h3 ^= view[i + 3]; h3 = Math.imul(h3 << 13 | h3 >>> 19, 16777619);
    }
    for (; i < limit; i++) h0 = Math.imul(h0 ^ view[i], 16777619);
    return limit + ":" + (h0 >>> 0) + ":" + (h1 >>> 0) + ":" + (h2 >>> 0) + ":" + (h3 >>> 0);
    return limit + ":" + h0 + ":" + h1 + ":" + h2 + ":" + h3;
  }

  var _sceneFingerprintScratch: any = null;

  // _sceneFingerprintView exposes the raw bits of the float data as u32 without
  // copying when the source is a Float32Array. A plain Array falls back to a
  // reused scratch buffer, so the walk still allocates nothing per frame.
  function _sceneFingerprintView(transforms: any, limit: any) {
    if (transforms instanceof Float32Array) {
      return new Uint32Array(transforms.buffer, transforms.byteOffset, Math.min(limit, transforms.length));
    }
    if (!_sceneFingerprintScratch || _sceneFingerprintScratch.f32.length < limit) {
      var buffer = new ArrayBuffer(Math.max(64, limit) * 4);
      _sceneFingerprintScratch = { f32: new Float32Array(buffer), u32: new Uint32Array(buffer) };
    }
    for (var i = 0; i < limit; i++) _sceneFingerprintScratch.f32[i] = transforms[i];
    return _sceneFingerprintScratch.u32;
  }

  // scenePlaneFingerprint folds the six frustum planes the same way. The cull
  // dispatch may be skipped only when BOTH the transforms and the planes
  // repeat, because a moving camera changes the survivor set on its own.
  function scenePlaneFingerprint(planes: any) {
    if (!planes || planes.length < 6) return "";
    var out = "";
    for (var p = 0; p < 6; p++) {
      var plane = planes[p];
      if (!plane) return "";
      out += plane[0] + "," + plane[1] + "," + plane[2] + "," + plane[3] + ";";
    }
    return out;
  }

  // Scratch buffers shared by every cull system. update() runs once per mesh per
  // frame, and it finishes with the data before it returns, so one shared
  // allocation is safe and it removes two per-mesh allocations per frame.
  var _cullResetScratch5 = new Uint32Array(5);
  var _cullResetScratch = _cullResetScratch5.subarray(0, 4);
  var _cullUniformBytes = new ArrayBuffer(INSTANCED_CULL_UNIFORM_SIZE);
  var _cullUniformF = new Float32Array(_cullUniformBytes);
  var _cullUniformU = new Uint32Array(_cullUniformBytes);

  // Upload an owned instanced stream from revision ranges when the consumer is
  // still based on the revision named by the producer. Ranges are [start,end)
  // instance pairs; any ambiguous or stale metadata safely falls back to a full
  // upload. The state is per GPU consumer, not per transient draw record.
  function sceneUploadInstancedStream(device: any, buffer: any, data: any, source: any, count: any, change: any, state: any, stride: any) {
    var rows = Math.max(0, Math.floor(sceneNumber(count, 0)));
    var width = Math.max(1, Math.floor(sceneNumber(stride, 16)));
    var capacity = Math.floor(sceneNumber(buffer && buffer.size, 0) / (width * 4));
    if (!buffer || !data || rows <= 0 || data.length < rows * width || capacity < rows) return false;
    var prior = state || (buffer._gosxInstancedUploadState || (buffer._gosxInstancedUploadState = {}));
    if (prior.source === source && prior.capacity === capacity && prior.count === rows &&
        ((change && change.revision !== undefined && prior.revision === change.revision) || (!change && prior.revision === null))) return true;
    var ranges = change && change.ranges;
    var validRanges = Array.isArray(ranges) && ranges.length > 0 && ranges.length % 2 === 0;
    if (validRanges) {
      var end = 0;
      for (var ri = 0; ri < ranges.length; ri += 2) {
        var startRow = ranges[ri], endRow = ranges[ri + 1];
        if (!Number.isInteger(startRow) || !Number.isInteger(endRow) || startRow < end || endRow <= startRow || endRow > rows) {
          validRanges = false; break;
        }
        end = endRow;
      }
    }
    var canPartial = !!change && change.full !== true && validRanges && prior.source === source && prior.capacity === capacity &&
      prior.count === rows && prior.revision === change.baseRevision && change.revision !== undefined && change.revision !== change.baseRevision;
    if (canPartial) {
      for (var wi = 0; wi < ranges.length; wi += 2) {
        var first = ranges[wi], last = ranges[wi + 1];
        var partial = data.subarray(first * width, last * width);
        device.queue.writeBuffer(buffer, first * width * 4, partial);
      }
    } else device.queue.writeBuffer(buffer, 0, data.subarray(0, rows * width));
    prior.source = source; prior.capacity = capacity; prior.count = rows;
    prior.revision = change && change.revision !== undefined ? change.revision : null;
    return true;
  }

  // sceneInstanceBatchBounds is one world-space box [minX, minY, minZ, maxX,
  // maxY, maxZ] around every instance: each centre plus or minus its scaled
  // radius. null when an input is not finite or too short.
  function sceneInstanceBatchBounds(transforms: any, count: any, radius: any): number[] | null {
    if (!transforms || !(count > 0) || transforms.length < count * 16 || !(radius >= 0)) return null;
    var box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (var i = 0; i < count; i++) {
      var base = i * 16, extent = radius * sceneInstanceColumnScale(transforms, base);
      for (var axis = 0; axis < 3; axis++) {
        var centre = transforms[base + 12 + axis];
        if (!Number.isFinite(centre - extent) || !Number.isFinite(centre + extent)) return null;
        if (centre - extent < box[axis]) box[axis] = centre - extent;
        if (centre + extent > box[axis + 3]) box[axis + 3] = centre + extent;
      }
    }
    return box;
  }

  // sceneBoundsInsideFrustum reports whether the box lies wholly inside all six
  // planes: its corner furthest against each normal is still on the inner side.
  function sceneBoundsInsideFrustum(planes: any, box: any): boolean {
    if (!planes || planes.length < 6 || !box) return false;
    for (var p = 0; p < 6; p++) {
      var plane = planes[p];
      if (!plane || plane.length < 4) return false;
      var nx = plane[0], ny = plane[1], nz = plane[2], d = plane[3];
      if (![nx, ny, nz, d].every(Number.isFinite)) return false;
      if (nx * box[nx < 0 ? 3 : 0] + ny * box[ny < 0 ? 4 : 1] + nz * box[nz < 0 ? 5 : 2] + d < 0) return false;
    }
    return true;
  }

  // Every mesh the built-in matrix kernel culls can share one layout and one
  // compiled pipeline; shader warm-up compiles it before the first such draw.
  const sceneInstancedCullShared = new WeakMap<any, any>();
  function sceneInstancedCullLayout(device: any, matrixInput: boolean) {
    return device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: matrixInput ? 4 : 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: matrixInput ? 5 : 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ],
    });
  }

  function sceneWarmupInstancedCull(device: any) {
    const key = device?.__gosxRawDevice || device;
    if (!device || sceneInstancedCullShared.has(key)) return;
    const shared: any = { bindGroupLayout: sceneInstancedCullLayout(device, true), pipeline: null };
    sceneInstancedCullShared.set(key, shared);
    const module = device.createShaderModule({ label: "gpu-cull-kernel", code: SCENE_INSTANCED_CULL_BUILTIN_WGSL });
    const guard = device.__gosxPipelineGuard;
    if (guard) { guard.pending++; guard.created++; }
    const done = function() { if (guard && --guard.pending === guard.deferredCount) guard.changed?.(); };
    sceneCompileComputePipeline(device, {
      module,
      descriptor: { layout: device.createPipelineLayout({ bindGroupLayouts: [shared.bindGroupLayout] }), compute: { module, entryPoint: "cullMatrices" } },
    }, function(pipeline: any) { shared.pipeline = pipeline; done(); }, function() { sceneInstancedCullShared.delete(key); done(); });
  }

  function createSceneInstancedCullSystem(device: any, mesh: any, options: any) {
    var createOptions = options || {};
    // Validate and extract cull parameters from the mesh entry.
    var authoredWGSL = (typeof mesh.cullKernelWGSL === "string" && mesh.cullKernelWGSL.trim()) ? mesh.cullKernelWGSL : null;
    // A mesh without an authored kernel still gets GPU culling: the built-in
    // kernel above covers the plain frustum case and scales the radius per
    // instance. An authored kernel wins, because it may cull on rules the
    // renderer cannot see.
    var cullWGSL = authoredWGSL || SCENE_INSTANCED_CULL_BUILTIN_WGSL;
    var usesBuiltinKernel = !authoredWGSL;
    var isIndexed = usesBuiltinKernel && createOptions.indexed === true;
    var matrixInput = usesBuiltinKernel && createOptions.matrixInput === true;
    var stride = matrixInput ? 64 : INSTANCED_CULL_RECORD_STRIDE;
    var entryPoint = matrixInput ? "cullMatrices" : "main";
    if (!usesBuiltinKernel && typeof mesh.cullKernelEntry === "string" && mesh.cullKernelEntry.trim()) entryPoint = mesh.cullKernelEntry;
    // Radius resolution order: the authored cullRadius, then the caller's
    // geometry-derived bound, then 2.0. The 2.0 tail is a last resort and it
    // under-estimates a large primitive, so 16a always supplies
    // options.fallbackRadius from the real local bounds.
    var cullRadius = (typeof mesh.cullRadius === "number" && mesh.cullRadius > 0)
      ? mesh.cullRadius
      : (sceneNumber(createOptions.fallbackRadius, 0) > 0 ? sceneNumber(createOptions.fallbackRadius, 0) : 2.0);
    // Constrain cullBackend to known values.
    var cullBackend = (typeof mesh.cullBackend === "string" && mesh.cullBackend.trim()) ? mesh.cullBackend.trim().toLowerCase() : "webgpu";
    if (cullBackend !== "webgpu") cullBackend = "webgpu";

    if (!cullWGSL) return null;

    // Instanced count is serialized as `count` (legacyProps); `instanceCount`
    // is often absent. Resolve instanceCount→count→0 so the cull buffer is
    // sized for the real instance count, not 1.
    var instanceCount = sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0));
    if (instanceCount <= 0) instanceCount = 1;
    // The renderer recreates matrix systems on a count change. Each thread
    // emits at most one survivor, so neither buffer needs growth space.
    var capacity = matrixInput ? Math.ceil(instanceCount) : Math.max(32, instanceCount + Math.floor(instanceCount / 4));

    var disposed = false;
    var ready = false;
    var computePipeline: any = null;
    var bindGroup: any = null;
    var boundRecordBytes = 0;
    // Static-scene skip state. uploadedOnce guards the very first frame: the
    // input buffer holds nothing until one upload lands, so no skip may happen
    // before it.
    var uploadedOnce = false;
    var lastTransformFingerprint: any = null;
    var seenBoundsKey = "", boundsKey = "", bounds: number[] | null = null;
    var lastPlaneKey = "";
    var lastUniformVertexCount = -1;
    var lastUniformRadius = -1;
    var lastDispatchInstanceCount = -1;

    var bufBytes = capacity * stride;
    // A storage binding or one-dimensional dispatch can hit device
    // limits before a direct draw exhausts vertex buffer space.
    if (matrixInput && (bufBytes > device.limits?.maxStorageBufferBindingSize ||
        bufBytes > device.limits?.maxBufferSize ||
        Math.ceil(capacity / 64) > device.limits?.maxComputeWorkgroupsPerDimension)) return null;

    var sharedInput = matrixInput && createOptions.matrixBuffer;
    var ownsInput = !sharedInput;
    var inputBuf = sharedInput || device.createBuffer({
      size: bufBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | (matrixInput ? GPUBufferUsage.VERTEX : 0),
      label: "gosx.cull.input",
    });
    var outputBuf = device.createBuffer({
      size: bufBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      label: "gosx.cull.output",
    });
    var drawArgsBuf = device.createBuffer({
      size: isIndexed ? 20 : 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
      label: "gosx.cull.drawArgs",
    });
    var stagingBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      label: "gosx.cull.staging",
    });
    var stagingMapping = false;
    var cullUniformBuf = device.createBuffer({
      size: INSTANCED_CULL_UNIFORM_SIZE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: "gosx.cull.uniform",
    });
    var shared = matrixInput ? sceneInstancedCullShared.get(device.__gosxRawDevice || device) : null;
    var bindGroupLayout = shared ? shared.bindGroupLayout : sceneInstancedCullLayout(device, matrixInput);
    var pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });

    function ensureBindGroup(liveCount: any) {
      var live = Math.max(1, Math.min(capacity, Math.floor(sceneNumber(liveCount, instanceCount || 1))));
      var liveBytes = live * stride;
      if (bindGroup && boundRecordBytes === liveBytes) return;
      boundRecordBytes = liveBytes;
      bindGroup = device.createBindGroup({ layout: bindGroupLayout, entries: [
        { binding: 0, resource: { buffer: cullUniformBuf, size: INSTANCED_CULL_UNIFORM_SIZE } },
        { binding: matrixInput ? 4 : 1, resource: { buffer: inputBuf, size: liveBytes } },
        { binding: matrixInput ? 5 : 2, resource: { buffer: outputBuf, size: liveBytes } },
        { binding: 3, resource: { buffer: drawArgsBuf, size: 16 } },
      ] });
    }

    function markReady(pipeline: any) {
      if (disposed) return;
      computePipeline = pipeline;
      ensureBindGroup(instanceCount);
      ready = true;
    }

    // If validation fails, leave the system unready so the caller draws all
    // instances. Per-module diagnostics keep overlapping builds independent.
    var cullMeshID = (mesh && mesh.id) || "?";
    if (shared && shared.pipeline) markReady(shared.pipeline);
    else {
      var cullModule = device.createShaderModule({ label: "gpu-cull-kernel", code: cullWGSL });
      sceneCompileComputePipeline(device, {
        module: cullModule,
        descriptor: { layout: pipelineLayout, compute: { module: cullModule, entryPoint: entryPoint } },
      }, markReady, function(reason: any) {
        if (disposed) return;
        console.warn("[gosx] gpu-cull: kernel pipeline failed for mesh '" + cullMeshID + "':", reason);
        sceneReportPipelineFailure("gpu-cull", cullMeshID, reason);
      });
    }

    return {
      inputBuf: inputBuf,
      outputBuf: outputBuf,
      drawArgsBuf: drawArgsBuf,
      cullUniformBuf: cullUniformBuf,
      capacity: capacity,
      cullRadius: cullRadius,
      instanceCount: instanceCount,
      usesBuiltinKernel: usesBuiltinKernel,
      matrixInput: matrixInput,
      indexed: isIndexed,
      lastSurvivors: null as any,  // null until first successful poll; then a number
      lastVertexCount: 0,
      // dispatchCount / skippedDispatchCount feed the renderer diagnostics so a
      // page can prove the static-scene skip fired.
      dispatchCount: 0,
      skippedDispatchCount: 0,

      isReady: function() { return ready; },

      // requestSurvivorReadback copies drawArgsBuf into the staging buffer so
      // pollSurvivors() can read it back on the CPU. Call once per encoder,
      // AFTER the compute dispatch (i.e. after update()). Zero overhead when
      // not called — the copy is only inserted when this method is invoked.
      requestSurvivorReadback: function(encoder: any) {
        if (!ready || disposed) return;
        encoder.copyBufferToBuffer(drawArgsBuf, 0, stagingBuf, 0, 16);
      },

      // pollSurvivors() asynchronously maps the staging buffer and stores the
      // survivor count. A mapping flag prevents overlapping mapAsync calls.
      // Returns without error if a map is already in flight.
      pollSurvivors: function() {
        var self = this, copy = stagingBuf;
        if (!ready || disposed || stagingMapping || !copy) return;
        stagingMapping = true;
        copy.mapAsync(GPUMapMode.READ).then(function() {
          if (disposed) { try { copy.unmap(); copy.destroy(); } catch (_e) {} stagingMapping = false; return; }
          try {
            var arr = new Uint32Array(copy.getMappedRange(0, 16));
            self.lastVertexCount = arr[0]; self.lastSurvivors = arr[1];
          } finally { copy.unmap(); stagingMapping = false; }
        }).catch(function() { if (disposed) try { copy.destroy(); } catch (_e) {} stagingMapping = false; });
      },

      // update() is called once per frame, before the main pass.
      // planes: [6][4] float array — [nx,ny,nz,d] per plane.
      // vertexCount: geometry primitive vertex count.
      // instanceRecords: packed matrices in matrixInput mode, otherwise 80B records,
      //   or null when the caller knows the input buffer already holds them.
      // instanceCount: number of active instances.
      // options.transformFingerprint: fold of the source transforms. When it
      //   repeats AND the frustum planes repeat, update() skips the reset, the
      //   upload and the dispatch. outputBuf and drawArgsBuf keep the previous
      //   frame's contents, so the caller's drawIndirect still draws the right
      //   survivors. Pass null to force work every frame.
      // options.maxInstanceScale: largest per-instance scale in the transforms.
      //   The built-in kernel scales per thread and ignores this. An authored
      //   kernel may ignore scale, so the uniform radius carries the bound.
      // Returns true when the dispatch was encoded, false when it was skipped.
      update: function(device: any, encoder: any, planes: any, vertexCount: any, instanceRecords: any, instanceCount: any, options: any) {
        if (disposed) return false;
        var opts = options || {};
        if (matrixInput && opts.inputAlreadyUploaded === true) uploadedOnce = true;
        if (!ready) {
          // A direct draw can consume the matrix input while the compute
          // pipeline compiles. The first dispatch reuses that same upload.
          if (matrixInput && instanceRecords?.byteLength && opts.inputAlreadyUploaded !== true) {
            var notReadyOpts = options || createOptions;
            if (notReadyOpts.uploadState) sceneUploadInstancedStream(device, inputBuf, instanceRecords, notReadyOpts.source, instanceCount, notReadyOpts.change, notReadyOpts.uploadState, 16);
            else device.queue.writeBuffer(inputBuf, 0, instanceRecords);
            uploadedOnce = true;
          }
          return false;
        }
        var fingerprint = typeof opts.transformFingerprint === "string" ? opts.transformFingerprint : null;
        var planeKey = scenePlaneFingerprint(planes);
        var radiusScale = usesBuiltinKernel
          ? 1
          : Math.max(1, sceneNumber(opts.maxInstanceScale, 1));
        var effectiveRadius = cullRadius * radiusScale;

        var sameUniforms = planeKey !== "" && planeKey === lastPlaneKey &&
          vertexCount === lastUniformVertexCount && effectiveRadius === lastUniformRadius &&
          instanceCount === lastDispatchInstanceCount;
        if (uploadedOnce && fingerprint !== null && fingerprint === lastTransformFingerprint && sameUniforms) {
          this.skippedDispatchCount += 1;
          return false;
        }

        // CRITICAL (Risk #1): reset drawArgs EVERY frame before dispatch.
        // drawArgs[1] = instanceCount accumulates via atomicAdd in the shader;
        // if not reset each frame it compounds across frames.
        var resetBuf = isIndexed ? _cullResetScratch5 : _cullResetScratch;
        resetBuf[0] = vertexCount;
        device.queue.writeBuffer(drawArgsBuf, 0, resetBuf);

        // Upload instance records.
        if (instanceRecords && instanceRecords.byteLength > 0 && opts.inputAlreadyUploaded !== true) {
          if (matrixInput && opts.uploadState) sceneUploadInstancedStream(device, inputBuf, instanceRecords, opts.source, instanceCount, opts.change, opts.uploadState, 16);
          else device.queue.writeBuffer(inputBuf, 0, instanceRecords);
          uploadedOnce = true;
        }

        // A transform-only update still needs a fresh visibility count, but the
        // camera, geometry and live count may all be unchanged.
        if (!sameUniforms) {
          // Upload cull uniforms: 6 planes (6*16=96B) + vertexCount u32 + radius f32 + 8B pad.
          var uf = _cullUniformF;
          var uu = _cullUniformU;
          for (var p = 0; p < 6; p++) {
            uf[p * 4 + 0] = planes[p][0]; // nx
            uf[p * 4 + 1] = planes[p][1]; // ny
            uf[p * 4 + 2] = planes[p][2]; // nz
            uf[p * 4 + 3] = planes[p][3]; // d
          }
          uu[24] = vertexCount;      // offset 96 = index 24 in u32 view
          uf[25] = effectiveRadius;  // offset 100 = index 25 in f32 view
          // Offset 104 carries the live count on both renderers. The built-in
          // kernel excludes zero-filled capacity beyond it. Older authored
          // kernels may treat the lane as padding.
          uu[26] = Math.max(0, Math.floor(instanceCount));
          uu[27] = 0;
          device.queue.writeBuffer(cullUniformBuf, 0, _cullUniformBytes);
        }

        ensureBindGroup(instanceCount);

        // Dispatch the cull compute pass.
        var pass = encoder.beginComputePass({ label: "gosx-instanced-cull" });
        pass.setPipeline(computePipeline);
        pass.setBindGroup(0, bindGroup);
        pass.dispatchWorkgroups(Math.ceil(Math.max(1, instanceCount) / 64));
        pass.end();

        lastTransformFingerprint = fingerprint;
        lastPlaneKey = planeKey;
        lastUniformVertexCount = vertexCount;
        lastUniformRadius = effectiveRadius;
        lastDispatchInstanceCount = instanceCount;
        this.dispatchCount += 1;
        return true;
      },

      // The box is built once per transform fingerprint, count and radius, so a
      // moving camera only tests planes. Instances that have no fingerprint, or
      // changed since the last call, are left to the GPU cull.
      allInsideFrustum: function(planes: any, transforms: any, count: any, radius: any, fingerprint: any) {
        if (!usesBuiltinKernel || fingerprint === null || fingerprint === undefined) return false;
        var key = fingerprint + "|" + count + "|" + radius;
        if (key !== seenBoundsKey) { seenBoundsKey = key; return false; }
        if (key !== boundsKey) { boundsKey = key; bounds = sceneInstanceBatchBounds(transforms, count, radius); }
        return sceneBoundsInsideFrustum(planes, bounds);
      },

      dispose: function() {
        disposed = true;
        if (inputBuf && ownsInput) inputBuf.destroy();
        if (outputBuf)     outputBuf.destroy();
        if (drawArgsBuf)   drawArgsBuf.destroy();
        if (cullUniformBuf) cullUniformBuf.destroy();
        if (stagingBuf) {
          if (!stagingMapping) stagingBuf.destroy();
          stagingBuf = null;
        }
        computePipeline = null;
        bindGroup = null;
        boundRecordBytes = 0;
        ready = false;
      },
    };
  }

  // cullSystemSignature returns a string key for the cull system. The system
  // is recreated when the kernel WGSL, entry point, radius, or capacity changes.
  function cullSystemSignature(mesh: any) {
    return JSON.stringify({
      cullKernelWGSL:  (typeof mesh.cullKernelWGSL  === "string") ? mesh.cullKernelWGSL  : "",
      cullKernelEntry: (typeof mesh.cullKernelEntry  === "string") ? mesh.cullKernelEntry  : "",
      cullRadius:      (typeof mesh.cullRadius       === "number") ? mesh.cullRadius       : 0,
      instanceCount:   sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0)),
    });
  }

  if (typeof window !== "undefined" && window.__gosx_scene3d_api) {
    Object.assign(window.__gosx_scene3d_api, {
      createSceneParticleSystem,
      sceneWarmupComputeParticleBuiltin,
      sceneWarmupInstancedCull,
      createSceneInstancedCullSystem,
      sceneUploadInstancedStream,
      cullSystemSignature,
      SCENE_INSTANCED_CULL_BUILTIN_WGSL,
      sceneInstanceColumnScale,
      sceneInstanceCullRadius,
      sceneInstancedMaxTransformScale,
      sceneInstanceTransformFingerprint,
      scenePlaneFingerprint,
      listSceneParticleForces,
      registerSceneParticleForce,
      registerSceneParticleForceKind,
      sceneComputeSystemSignature,
      unregisterSceneParticleForce,
      sceneShaderModuleError,
      sceneReportPipelineFailure,
    });
  }
