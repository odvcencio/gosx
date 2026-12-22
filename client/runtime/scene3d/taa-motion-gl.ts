// WebGL2 temporal resolve with motion vectors, used by the temporal history.
//
// Static geometry reprojects through the scene depth and the previous view, as
// before. Moving retained meshes and skinned meshes draw a velocity pass into
// an RGBA16F target with its own depth: rg = uv offset to the previous frame,
// b = clip w, a = 1. The resolve uses a mover's offset only where that mover is
// the visible surface (its w matches the scene depth), and then skips the
// depth-change rejection, so a moving mesh keeps its own history instead of
// restarting every frame. Pixels near an ocean or pool surface keep less
// history, because the water moves without depth. Objects with no previous
// record, CPU-baked world meshes and particles keep camera reprojection. The
// source is built on first use: its view-position helper is the renderer's.
function sceneWebGLTAAResolveSource() { return `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform sampler2D u_history;
uniform sampler2D u_historyDepth;
uniform sampler2D u_velocity;
uniform mat4 u_inverseView;
uniform mat4 u_previousView;
uniform mat4 u_previousProjection;
uniform vec4 u_temporalParams;
uniform vec4 u_temporalJitter;
uniform vec4 u_motion;
uniform vec4 u_ocean;
uniform vec4 u_pools[4];
out vec4 fragColor;
${SCENE_POST_VIEW_POSITION_GLSL}
vec3 toYCoCg(vec3 c) { return vec3(dot(c, vec3(0.25, 0.5, 0.25)), c.r * 0.5 - c.b * 0.5, -c.r * 0.25 + c.g * 0.5 - c.b * 0.25); }
vec3 fromYCoCg(vec3 c) { return vec3(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z); }
bool waterAt(vec3 world) {
    if (u_ocean.z > 0.5 && abs(world.y - u_ocean.x) <= u_ocean.y) return true;
    for (int k = 0; k < 4; k++) {
        vec4 pool = u_pools[k];
        if (pool.w > 0.5 && abs(world.x) <= pool.x && abs(world.z) <= pool.y && abs(world.y) <= pool.z) return true;
    }
    return false;
}
void main() {
    vec4 current = texture(u_texture, v_uv);
    float depth = texture(u_depthTexture, v_uv).r;
    vec2 texel = 1.0 / vec2(textureSize(u_texture, 0));
    if (u_temporalParams.w < 0.5) { fragColor = current; return; }
    float nearDepth = depth, farDepth = depth;
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
        float d = texture(u_depthTexture, v_uv + vec2(x, y) * texel).r;
        nearDepth = min(nearDepth, d); farDepth = max(farDepth, d);
    }
    if (nearDepth >= 0.999999) { fragColor = current; return; }
    bool coverageEdge = farDepth >= 0.999999;
    if (coverageEdge) depth = nearDepth;
    vec3 viewPosition = postViewPosition(v_uv, depth);
    vec4 world = u_inverseView * vec4(viewPosition, 1);
    vec4 previousPosition = u_previousView * world;
    vec4 clip = u_previousProjection * previousPosition;
    if (clip.w <= 0.0) { fragColor = current; return; }
    vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
    bool mover = false;
    float maskReactive = 0.0;
    if (u_motion.x > 0.5) {
        vec4 velocity = texture(u_velocity, v_uv);
        if (velocity.a > 0.5 && velocity.a < 1.5 && abs(velocity.b + viewPosition.z) <= 0.02 * abs(viewPosition.z) + 0.02) { uv = v_uv + velocity.xy; mover = true; }
        if (velocity.a > 1.5) maskReactive = 1.0;
    }
    if (any(lessThan(uv, vec2(0))) || any(greaterThan(uv, vec2(1)))) { fragColor = current; return; }
    if (!mover) {
        float oldDepth = texture(u_historyDepth, uv).r;
        if (coverageEdge) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++)
            oldDepth = min(oldDepth, texture(u_historyDepth, uv + vec2(x, y) * texel).r);
        oldDepth = oldDepth * 2.0 - 1.0;
        float oldZ = (u_previousProjection[3][2] - oldDepth * u_previousProjection[3][3]) /
                     (oldDepth * u_previousProjection[2][3] - u_previousProjection[2][2]);
        if (abs(oldZ - previousPosition.z) > u_temporalParams.z * max(1.0, abs(previousPosition.z))) { fragColor = current; return; }
    }
    vec4 low = vec4(1e20), high = vec4(-1e20), mean = vec4(0), square = vec4(0);
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
        vec4 sampleColor = texture(u_texture, v_uv + vec2(x, y) * texel);
        vec4 c = vec4(toYCoCg(sampleColor.rgb), sampleColor.a);
        low = min(low, c); high = max(high, c); mean += c / 9.0; square += c * c / 9.0;
    }
    vec4 sigma = sqrt(max(vec4(0), square - mean * mean));
    low = max(low, mean - sigma * u_temporalParams.y);
    high = min(high, mean + sigma * u_temporalParams.y);
    vec2 historyUV = coverageEdge ? uv + u_temporalJitter.xy - u_temporalJitter.zw : uv;
    if (any(lessThan(historyUV, vec2(0))) || any(greaterThan(historyUV, vec2(1)))) { fragColor = current; return; }
    vec4 historySample = texture(u_history, historyUV);
    vec4 bounded = clamp(vec4(toYCoCg(historySample.rgb), historySample.a), low, high);
    vec3 history = fromYCoCg(bounded.rgb);
    float motion = length((historyUV - v_uv) / texel);
    float change = abs(toYCoCg(history).x - toYCoCg(current.rgb).x);
    float reactive = max(maskReactive, waterAt(world.xyz) ? 0.75 : 0.0);
    float weight = u_temporalParams.x * exp(-motion * 0.05) / (coverageEdge ? 1.0 : 1.0 + change * 8.0) * (1.0 - reactive * 0.85);
    fragColor = vec4(mix(current.rgb, history, weight), mix(current.a, bounded.a, weight));
}`; }

// The velocity pass. GOSX_SKINNED adds the current and previous joint palettes
// (the same u_modelMatrix * skin order as SCENE_PBR_SKINNED_VERTEX_SOURCE).
const SCENE_WEBGL_MOTION_VERTEX_SOURCE = `
layout(location=0) in vec3 a_position;
layout(location=1) in vec4 a_joints;
layout(location=2) in vec4 a_weights;
uniform mat4 u_current;
uniform mat4 u_previous;
#ifdef GOSX_SKINNED
uniform mat4 u_joints[64];
uniform mat4 u_previousJoints[64];
#endif
out vec4 v_current;
out vec4 v_previous;
void main() {
    vec4 p = vec4(a_position, 1.0), q = p;
#ifdef GOSX_SKINNED
    ivec4 j = ivec4(a_joints);
    p = (a_weights.x * u_joints[j.x] + a_weights.y * u_joints[j.y] + a_weights.z * u_joints[j.z] + a_weights.w * u_joints[j.w]) * p;
    q = (a_weights.x * u_previousJoints[j.x] + a_weights.y * u_previousJoints[j.y] + a_weights.z * u_previousJoints[j.z] + a_weights.w * u_previousJoints[j.w]) * q;
#endif
    v_current = u_current * p;
    v_previous = u_previous * q;
    gl_Position = v_current;
}`;
const SCENE_WEBGL_MOTION_FRAGMENT_SOURCE = `#version 300 es
precision highp float;
in vec4 v_current;
in vec4 v_previous;
out vec4 fragColor;
void main() { if (v_previous.w <= 0.0) discard; fragColor = vec4((v_previous.xy / v_previous.w - v_current.xy / v_current.w) * 0.5, v_current.w, 1.0); }`;

// sceneWebGLTAAWaterRegions packs the ocean band and up to four pools, as
// sceneWebGPUTAAWaterRegions does for the WebGPU resolve.
function sceneWebGLTAAWaterRegions(bundle: any, out: Float32Array) {
  var ocean = bundle && bundle.environment && bundle.environment.ocean;
  out[0] = ocean ? sceneNumber(ocean.level, 0) : 0;
  out[1] = ocean ? Math.max(0.05, sceneNumber(ocean.waveHeight, 0.8) * 0.75) : 0;
  out[2] = ocean ? 1 : 0;
  out[3] = 0;
  var pools = Array.isArray(bundle && bundle.waterSystems) ? bundle.waterSystems : [];
  for (var k = 0; k < 4; k++) {
    var pool = pools[k], base = 4 + k * 4;
    out[base] = pool ? Math.max(0.001, sceneNumber(pool.poolWidth, 1)) : 0;
    out[base + 1] = pool ? Math.max(0.001, sceneNumber(pool.poolLength, 1)) : 0;
    out[base + 2] = pool ? 0.2 * Math.max(0.001, sceneNumber(pool.poolHeight, 1)) + 0.02 : 0;
    out[base + 3] = pool ? 1 : 0;
  }
}

// sceneWebGLMotionProgram compiles the rigid or skinned velocity program once.
// Two 64-joint palettes need 512 vertex uniform vectors; smaller GPUs skip
// skinned movers.
function sceneWebGLMotionProgram(st: any, skinned: boolean) {
  var gl = st.gl, key = skinned ? "skinned" : "rigid";
  if (st.programs[key] !== undefined) return st.programs[key];
  if (skinned && !(gl.getParameter(gl.MAX_VERTEX_UNIFORM_VECTORS) >= 528)) return st.programs[key] = null;
  var vertex = "#version 300 es\n" + (skinned ? "#define GOSX_SKINNED 1\n" : "") + SCENE_WEBGL_MOTION_VERTEX_SOURCE;
  return st.programs[key] = scenePBRCreateProgramInfo(gl, vertex, SCENE_WEBGL_MOTION_FRAGMENT_SOURCE, "Motion vector shader", function(p: any) {
    return { uniforms: { current: gl.getUniformLocation(p, "u_current"), previous: gl.getUniformLocation(p, "u_previous"), joints: gl.getUniformLocation(p, "u_joints[0]"), previousJoints: gl.getUniformLocation(p, "u_previousJoints[0]") } };
  });
}

function sceneWebGLMotionRelease(st: any) {
  var gl = st.gl, t = st.target;
  if (t) { gl.deleteFramebuffer(t.fbo); gl.deleteTexture(t.texture); gl.deleteRenderbuffer(t.depth); }
  st.target = null; st.width = st.height = 0;
}

// sceneWebGLMotionTarget returns the RGBA16F velocity target with its own depth.
function sceneWebGLMotionTarget(st: any, w: number, h: number) {
  if (st.target && st.width === w && st.height === h) return st.target;
  sceneWebGLMotionRelease(st);
  var gl = st.gl, texture = gl.createTexture(), depth = gl.createRenderbuffer(), fbo = gl.createFramebuffer();
  st.width = w; st.height = h;
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, w, h);
  for (var p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
  for (var q of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, q, gl.CLAMP_TO_EDGE);
  gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
  return st.target = { texture: texture, depth: depth, fbo: fbo };
}

// sceneWebGLMotionRecord stores this frame's model matrix and joint palette,
// keeps last frame's beside them, and reports whether either changed. A first
// sighting only records.
function sceneWebGLMotionRecord(st: any, obj: any, model: ArrayLike<number>, joints: Float32Array | null): any {
  var size = joints ? Math.min(joints.length, 1024) : 0, record = st.records.get(obj.id);
  if (!record) {
    var first = new Float32Array(16);
    for (var i = 0; i < 16; i++) first[i] = model[i];
    st.records.set(obj.id, { model: first, previous: new Float32Array(16), joints: joints ? joints.slice(0, size) : null, previousJoints: null, seen: st.frame });
    return null;
  }
  record.seen = st.frame;
  var next = record.previous, moved = false;
  record.previous = record.model;
  record.model = next;
  for (var k = 0; k < 16; k++) {
    next[k] = model[k];
    if (record.previous[k] !== next[k]) moved = true;
  }
  if (!joints) { record.previousJoints = record.joints = null; return moved ? record : null; }
  var reuse = record.previousJoints && record.previousJoints.length === size ? record.previousJoints : new Float32Array(size);
  record.previousJoints = record.joints && record.joints.length === size ? record.joints : joints.slice(0, size);
  reuse.set(joints.length === size ? joints : joints.subarray(0, size));
  record.joints = reuse;
  for (var j = 0; !moved && j < size; j++) moved = reuse[j] !== record.previousJoints[j];
  return moved ? record : null;
}

// sceneWebGLMotionCollect returns the retained and skinned meshes that moved
// since last frame and forgets objects that left the scene.
function sceneWebGLMotionCollect(st: any, objects: any[]) {
  var movers: any[] = [];
  st.frame += 1;
  for (var i = 0; i < objects.length; i++) {
    var obj = objects[i];
    if (!obj || obj.viewCulled || !obj.id || !obj.directVertices) continue;
    var joints = objectIsSkinned(obj) && obj.skin.jointMatrices instanceof Float32Array && obj.skin.jointMatrices.length >= 16 ? obj.skin.jointMatrices : null;
    if (!obj.retainedGeometry && !joints) continue;
    var record = sceneWebGLMotionRecord(st, obj, obj.modelMatrix && obj.modelMatrix.length >= 16 ? obj.modelMatrix : SCENE_WEBGL_MOTION_IDENTITY, joints);
    if (record) movers.push({ obj: obj, record: record });
  }
  st.records.forEach(function(record: any, id: any) { if (record.seen !== st.frame) st.records.delete(id); });
  return movers;
}


// An instanced mesh's velocity: its current and previous instance matrices come in as per-instance attributes (slots 1 to 4 and 5 to 8), so
// the pass reads them from vertex streams. The mask program, for a blended mover, writes the reactive value (a = 2) only where the scene
// depth lets the mover show: an occluded one discards.
const SCENE_WEBGL_MOTION_INSTANCED_VERTEX_SOURCE = `
layout(location=0) in vec3 a_position;
layout(location=1) in vec4 a_c0;
layout(location=2) in vec4 a_c1;
layout(location=3) in vec4 a_c2;
layout(location=4) in vec4 a_c3;
layout(location=5) in vec4 a_p0;
layout(location=6) in vec4 a_p1;
layout(location=7) in vec4 a_p2;
layout(location=8) in vec4 a_p3;
uniform mat4 u_current;
uniform mat4 u_previous;
out vec4 v_current;
out vec4 v_previous;
void main() {
    vec4 p = vec4(a_position, 1.0);
    v_current = u_current * (mat4(a_c0, a_c1, a_c2, a_c3) * p);
    v_previous = u_previous * (mat4(a_p0, a_p1, a_p2, a_p3) * p);
    gl_Position = v_current;
}`;
const SCENE_WEBGL_MOTION_MASK_FRAGMENT_SOURCE = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec4 v_current;
in vec4 v_previous;
uniform sampler2D u_sceneDepth;
out vec4 fragColor;
void main() {
    if (gl_FragCoord.z > texelFetch(u_sceneDepth, ivec2(gl_FragCoord.xy), 0).r) discard;
    fragColor = vec4(0.0, 0.0, 0.0, 2.0);
}`;

// sceneWebGLMotionInstancedProgram compiles the instanced velocity program ("velocity") or the reactive mask program ("mask") once.
function sceneWebGLMotionInstancedProgram(st: any, kind: string) {
  var gl = st.gl, key = "instanced-" + kind;
  if (st.programs[key] !== undefined) return st.programs[key];
  var fragment = kind === "mask" ? SCENE_WEBGL_MOTION_MASK_FRAGMENT_SOURCE : SCENE_WEBGL_MOTION_FRAGMENT_SOURCE;
  return st.programs[key] = scenePBRCreateProgramInfo(gl, "#version 300 es\n" + SCENE_WEBGL_MOTION_INSTANCED_VERTEX_SOURCE, fragment, "Instanced motion vector shader", function(p: any) {
    return { uniforms: { current: gl.getUniformLocation(p, "u_current"), previous: gl.getUniformLocation(p, "u_previous"), sceneDepth: gl.getUniformLocation(p, "u_sceneDepth") } };
  });
}

// sceneWebGLInstancedMotionInfo is what the velocity pass needs of one scene InstancedMesh: its instance count, current matrices and geometry,
// whether it blends (it then marks the reactive mask instead of writing a vector), and the calls that bind its position stream and a matrix
// stream as per-instance attributes. h is the renderer's instancing helpers. It is null while the mesh cannot draw.
function sceneWebGLInstancedMotionInfo(h: any, gl: any, bundle: any, mesh: any, index: number) {
  if (!mesh || !mesh.transforms || mesh.viewCulled) return null;
  var count = sceneNumber(mesh.instanceCount, sceneNumber(mesh.count, 0)), geom = count > 0 ? h.geometry(mesh) : null;
  if (!geom || geom.vertexCount <= 0) return null;
  if (!mesh._cachedTransforms) mesh._cachedTransforms = h.prepare(h.owner(mesh, index), mesh.transforms);
  var data = mesh._cachedTransforms;
  count = data ? Math.min(count, h.capacity(data, 16)) : 0;
  if (count <= 0) return null;
  var materials = Array.isArray(bundle.materials) ? bundle.materials : [];
  var mat = materials[sceneNumber(mesh.materialIndex, 0)] || (mesh.color ? { color: mesh.color, roughness: sceneNumber(mesh.roughness, 0.5), metalness: sceneNumber(mesh.metalness, 0) } : null);
  return { count: count, matrices: data, vertexCount: geom.vertexCount, blended: h.renderPass(mesh, mat) !== "opaque",
    bindPositions: function(location: number) { return h.bindPositions(location, geom.positions, 3, [0, 0, 0]); },
    bindMatrices: function(slot: string, base: number, array: Float32Array) { gl.bindBuffer(gl.ARRAY_BUFFER, h.upload(mesh, index, slot, array)); h.bindMatrices(base); },
    finish: function(base: number) { h.finish({ instanceMatrix: base }); } };
}

// sceneWebGLMotionCollectInstanced returns the instanced meshes whose matrices changed since last frame, each with last frame's matrices
// (a slot a count change added is its own previous), and counts the movers it leaves untracked when tracking is off.
function sceneWebGLMotionCollectInstanced(st: any, bundle: any, helpers: any, track: boolean) {
  var meshes = Array.isArray(bundle && bundle.instancedMeshes) ? bundle.instancedMeshes : [], out: any[] = [];
  st.untracked = 0;
  for (var i = 0; i < meshes.length; i++) {
    var info = helpers && helpers.instanced ? sceneWebGLInstancedMotionInfo(helpers.instanced, st.gl, bundle, meshes[i], i) : null, id = meshes[i] && meshes[i].id || "index:" + i;
    if (!info) continue;
    var seen = st.frame;
    var record = st.instanced.get(id), count = info.count, current = info.matrices;
    // An automatic batch stands for ordinary meshes: always tracked, by object
    // id, since its slots move as objects enter and leave the view.
    var ids = meshes[i]._gosxObjectBatch ? meshes[i].sourceObjectIds : null;
    if (!record) { st.instanced.set(id, { data: new Float32Array(current.subarray(0, count * 16)), count, seen, ids: ids && ids.slice() }); continue; }
    record.seen = seen;
    if (ids) {
      var held = new Map<string, number>(record.ids?.map((held: string, at: number) => [held, at]));
      var aligned = new Float32Array(current.subarray(0, count * 16));
      for (var j = 0; j < count; j++) {
        var from = held.get(ids[j]);
        if (from !== undefined) aligned.set(record.data.subarray(from * 16, from * 16 + 16), j * 16);
      }
      record.data = aligned; record.count = count; record.ids = ids.slice(); record.spare = null;
    }
    var changed = record.count !== count;
    for (var k = 0, n = Math.min(record.count, count) * 16; !changed && k < n; k++) changed = record.data[k] !== current[k];
    if (!changed) { if (ids) record.data.set(current.subarray(0, count * 16)); continue; }
    // Reuse both buffers for consecutive frames with the same instance count.
    var nFloats = count * 16, previous = record.data;
    var copy = record.spare?.length === nFloats ? record.spare : new Float32Array(nFloats);
    copy.set(current.length === nFloats ? current : current.subarray(0, nFloats));
    if (track || ids) {
      if (previous.length !== nFloats) {
        var resized = copy.slice();
        resized.set(previous.subarray(0, Math.min(record.count, count) * 16));
        previous = resized;
      }
      out.push({ mesh: meshes[i], info, previous, id });
    } else st.untracked += 1;
    record.spare = previous.length === nFloats ? previous : null;
    record.data = copy; record.count = count;
  }
  st.instanced.forEach(function(record: any, id: any) { if (record.seen !== st.frame) st.instanced.delete(id); });
  return out;
}

// sceneWebGLMotionDrawInstanced draws the instanced movers: opaque ones into the velocity target with their vectors, blended ones into the
// reactive mask where the scene depth shows them. It returns the draws made.
function sceneWebGLMotionDrawInstanced(st: any, movers: any[], depthTexture: any) {
  var gl = st.gl, drawn = 0;
  st.instancedVelocityDraws = 0; st.instancedMaskDraws = 0; st.maskDrawn = false;
  for (var pass = 0; pass < 2; pass++) {
    var mask = pass === 1;
    if ((mask && !depthTexture) || !movers.some(item => Boolean(item.info.blended) === mask)) continue;
    var info = sceneWebGLMotionInstancedProgram(st, mask ? "mask" : "velocity");
    if (!info || !scenePBRProgramReady(gl, info.program)) continue;
    if (pass === 1) {
      st.maskDrawn = true;
      gl.disable(gl.DEPTH_TEST); gl.depthMask(false); gl.enable(gl.BLEND);
      gl.blendEquationSeparate(gl.FUNC_ADD, gl.MAX); gl.blendFuncSeparate(gl.ZERO, gl.ONE, gl.ONE, gl.ONE);
      gl.activeTexture(gl.TEXTURE0 + 5); gl.bindTexture(gl.TEXTURE_2D, depthTexture);
    }
    gl.useProgram(info.program);
    gl.uniformMatrix4fv(info.uniforms.current, false, st.currentVP); gl.uniformMatrix4fv(info.uniforms.previous, false, st.previousVP);
    if (pass === 1) gl.uniform1i(info.uniforms.sceneDepth, 5);
    for (var m = 0; m < movers.length; m++) {
      var item = movers[m], blended = item.info.blended === true;
      if (blended !== (pass === 1) || (pass === 1 && !depthTexture)) continue;
      if (item.info.bindPositions(0) <= 0) continue;
      item.info.bindMatrices("transforms", 1, item.info.matrices);
      if (pass === 0) item.info.bindMatrices("previousTransforms", 5, item.previous);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, item.info.vertexCount, item.info.count);
      item.info.finish(1); if (pass === 0) item.info.finish(5);
      if (pass === 0) st.instancedVelocityDraws += 1; else st.instancedMaskDraws += 1;
      drawn += 1;
    }
  }
  return drawn;
}

// sceneWebGLMotionDrawOne draws one mover with its current and previous
// transforms (and joint palettes). It returns false when the mover cannot draw.
function sceneWebGLMotionDrawOne(st: any, item: any, helpers: any) {
  var gl = st.gl, obj = item.obj, record = item.record, skinned = !!record.previousJoints;
  var info = sceneWebGLMotionProgram(st, skinned), count = Math.max(0, Math.floor(sceneNumber(obj.vertexCount, 0)));
  if (!info || !scenePBRProgramReady(gl, info.program)) return false;
  if (!helpers.attribute(obj, "positions", 0, 3, helpers.data(obj.vertices, "positions", count, 3))) return false;
  if (skinned && !(helpers.attribute(obj, "joints", 1, 4, helpers.data(obj.vertices, "joints", count, 4)) && helpers.attribute(obj, "weights", 2, 4, helpers.data(obj.vertices, "weights", count, 4)))) return false;
  gl.useProgram(info.program);
  sceneMat4MultiplyInto(st.current, st.currentVP, record.model); sceneMat4MultiplyInto(st.previous, st.previousVP, record.previous);
  gl.uniformMatrix4fv(info.uniforms.current, false, st.current); gl.uniformMatrix4fv(info.uniforms.previous, false, st.previous);
  if (skinned) { gl.uniformMatrix4fv(info.uniforms.joints, false, record.joints); gl.uniformMatrix4fv(info.uniforms.previousJoints, false, record.previousJoints); }
  var indexCount = helpers.indices(obj);
  if (indexCount > 0) gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0); else gl.drawArrays(gl.TRIANGLES, 0, count);
  return true;
}

// sceneWebGLMotionReadback is a test-only switch, live only while the render-truth switch (window.__gosx_scene3d_render_truth) is on: a page that sets
// window.__gosx_scene3d_webgl_taa_readback = true gets the frame's velocity target as mount.__gosxScene3DWebGLTAAReadback, read as floats, or
// as half floats when the float read is refused (the result says which). The velocity framebuffer is bound.
function sceneWebGLMotionReadback(st: any, w: number, h: number) {
  var page: any = typeof window !== "undefined" ? window : null, gl = st.gl;
  if (!page || page.__gosx_scene3d_webgl_taa_readback !== true || page.__gosx_scene3d_render_truth !== true || !gl.canvas || !gl.canvas.parentNode) return;
  page.__gosx_scene3d_webgl_taa_readback = false;
  var data = new Float32Array(w * h * 4), read = "float read";
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, data);
  if (gl.getError() !== gl.NO_ERROR) {
    var half = new Uint16Array(w * h * 4), unhalf = function(v: number) {
      var e = (v >> 10) & 31, m = v & 1023, sign = v & 32768 ? -1 : 1;
      return e === 0 ? sign * m * 5.960464477539063e-8 : e === 31 ? (m ? NaN : sign * Infinity) : sign * Math.pow(2, e - 15) * (1 + m / 1024);
    };
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.HALF_FLOAT, half);
    read = gl.getError() === gl.NO_ERROR ? "half-float fallback" : "failed";
    for (var i = 0; i < half.length; i++) data[i] = unhalf(half[i]);
  }
  // WebGL reads from the bottom row up; the result is top row first, as the WebGPU one is.
  var flipped = new Float32Array(w * h * 4);
  for (var y = 0; y < h; y++) flipped.set(data.subarray(y * w * 4, (y + 1) * w * 4), (h - 1 - y) * w * 4);
  gl.canvas.parentNode.__gosxScene3DWebGLTAAReadback = { frame: st.frame, width: w, height: h, format: "rgba16float", rowsTopFirst: true, read: read, jitterPx: st.jitterPx, data: flipped,
    channels: { r: "uv x offset, previous frame minus this frame (x grows rightward)", g: "uv y offset, previous frame minus this frame (y grows upward, as the texture is addressed)", b: "clip w of the moving surface", a: "1 a mover's vector, 2 the reactive mask, 0 nothing drawn" } };
}

// sceneWebGLMotionDraw renders the movers into the velocity target and puts
// back the blend, cull and depth-test switches it changed.
function sceneWebGLMotionDraw(st: any, movers: any[], helpers: any, w: number, h: number, instanced: any[], sceneDepth: any): number {
  var gl = st.gl, t = sceneWebGLMotionTarget(st, w, h), drawn = 0;
  var blend = gl.isEnabled(gl.BLEND), cull = gl.isEnabled(gl.CULL_FACE), depthTest = gl.isEnabled(gl.DEPTH_TEST);
  var blendState = instanced.some((item: any) => item.info.blended) ? [gl.BLEND_EQUATION_RGB, gl.BLEND_EQUATION_ALPHA, gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map((key: number) => gl.getParameter(key)) : null;
  gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo); gl.viewport(0, 0, w, h);
  gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true);
  gl.clearColor(0, 0, 0, 0); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (!st.vao) st.vao = gl.createVertexArray();
  gl.bindVertexArray(st.vao);
  for (var m = 0; m < movers.length; m++) if (sceneWebGLMotionDrawOne(st, movers[m], helpers)) drawn += 1;
  if (instanced.length) drawn += sceneWebGLMotionDrawInstanced(st, instanced, sceneDepth);
  sceneWebGLMotionReadback(st, w, h);
  gl.bindVertexArray(null);
  if (blend) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
  if (st.maskDrawn && blendState) { gl.blendEquationSeparate(blendState[0], blendState[1]); gl.blendFuncSeparate(blendState[2], blendState[3], blendState[4], blendState[5]); gl.depthMask(true); gl.activeTexture(gl.TEXTURE0 + 5); gl.bindTexture(gl.TEXTURE_2D, null); gl.activeTexture(gl.TEXTURE0); }
  if (cull) gl.enable(gl.CULL_FACE);
  if (depthTest) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
  return drawn;
}

// Seed transforms on the first frame and draw only with valid history.
function sceneWebGLMotionUpdate(st: any, bundle: any, helpers: any, sceneDepth: any, matrices: Float32Array[], size: number[], draw = true) {
  var projection = matrices[0], view = matrices[1], previousProjection = matrices[2], previousView = matrices[3];
  sceneWebGLTAAWaterRegions(bundle, st.water);
  var movers = sceneWebGLMotionCollect(st, (bundle && bundle.meshObjects) || []);
  // Instanced meshes are collected on every frame, so their records stay current, and drawn only when there is history to reproject.
  var instanced = sceneWebGLMotionCollectInstanced(st, bundle, helpers || st.lastHelpers, st.track);
  if (helpers) st.lastHelpers = helpers;
  sceneMat4MultiplyInto(st.currentVP, projection, view); sceneMat4MultiplyInto(st.previousVP, previousProjection, previousView);
  st.jitterPx = [(previousProjection[8] - projection[8]) / projection[11] * size[0] / 2, (previousProjection[9] - projection[9]) / projection[11] * size[1] / 2];
  var wanted = typeof window !== "undefined" && window.__gosx_scene3d_webgl_taa_readback === true && scenePBRRenderTruth().enabled();
  var drawn = draw && (movers.length || instanced.length || wanted) && helpers ? sceneWebGLMotionDraw(st, movers, helpers, size[0], size[1], instanced, sceneDepth) : 0;
  st.active = drawn > 0;
  var gl = st.gl;
  if (scenePBRRenderTruth().enabled() && gl.canvas && gl.canvas.parentNode) {
    gl.canvas.parentNode.setAttribute("data-gosx-scene3d-render-taa-movers", String(drawn));
    gl.canvas.parentNode.setAttribute("data-gosx-scene3d-render-taa-instanced-velocity-draws", String(st.instancedVelocityDraws));
    gl.canvas.parentNode.setAttribute("data-gosx-scene3d-render-taa-untracked-movers", String(st.untracked));
    gl.canvas.parentNode.setAttribute("data-gosx-scene3d-render-taa-instanced-mask-draws", String(st.instancedMaskDraws));
  }
  return st.active && st.target ? st.target.texture : null;
}

// sceneWebGLMotionBindResolve binds the velocity target to texture unit 4 and
// sets the motion and water uniforms on the resolve program.
function sceneWebGLMotionBindResolve(st: any, program: any) {
  var gl = st.gl;
  gl.activeTexture(gl.TEXTURE0 + 4); gl.bindTexture(gl.TEXTURE_2D, st.active && st.target ? st.target.texture : null);
  gl.uniform1i(sceneWaterUniformLocation(gl, program, "u_velocity"), 4);
  gl.uniform4f(sceneWaterUniformLocation(gl, program, "u_motion"), st.active ? 1 : 0, 0, 0, 0);
  gl.uniform4fv(sceneWaterUniformLocation(gl, program, "u_ocean"), st.ocean);
  gl.uniform4fv(sceneWaterUniformLocation(gl, program, "u_pools[0]"), st.pools);
}

const SCENE_WEBGL_MOTION_IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

// createSceneWebGLMotionVectors owns the velocity target and the per-object
// records of last frame's model matrix and joint palette. helpers comes from
// the PBR renderer: { attribute, data, indices } bind an object's cached
// direct streams and authored indices.
function createSceneWebGLMotionVectors(gl: any) {
  var water = new Float32Array(20);
  var canDraw = Boolean(gl.getExtension("EXT_color_buffer_float"));
  var st: any = { gl: gl, records: new Map(), instanced: new Map(), maskDrawn: false, track: false, untracked: 0, instancedVelocityDraws: 0, instancedMaskDraws: 0, lastHelpers: null, programs: {}, target: null, vao: null, width: 0, height: 0, frame: 0, active: false,
    current: new Float32Array(16), previous: new Float32Array(16), currentVP: new Float32Array(16), previousVP: new Float32Array(16),
    water: water, ocean: water.subarray(0, 4), pools: water.subarray(4, 20) };
  return {
    begin: function(track: boolean) { st.active = false; st.track = track === true; st.instancedVelocityDraws = st.instancedMaskDraws = 0; st.maskDrawn = false; },
    update: function(bundle: any, helpers: any, sceneDepth: any, matrices: Float32Array[], size: number[], draw = true) { return sceneWebGLMotionUpdate(st, bundle, helpers, sceneDepth, matrices, size, draw && canDraw); },
    stats: function() { return { taaInstancedVelocityDraws: st.instancedVelocityDraws, taaInstancedMaskDraws: st.instancedMaskDraws, taaUntrackedMovers: st.untracked }; },
    bindResolve: function(program: any) { sceneWebGLMotionBindResolve(st, program); },
    reset: function() { st.records.clear(); st.instanced.clear(); st.active = false; },
    dispose: function() {
      sceneWebGLMotionRelease(st); st.records.clear(); st.instanced.clear();
      if (st.vao) gl.deleteVertexArray(st.vao);
      for (const info of Object.values(st.programs) as any[]) info?.dispose?.();
      st.vao = null; st.programs = {}; st.lastHelpers = null;
    },
  };
}
