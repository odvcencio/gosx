// Motion that arrives after the first frame: entry and exit transitions of the
// records commands add and remove, model transitions, clip and timeline poses
// of every record kind, and animated material values.

const SCENE_MOTION_KINDS = [
  ["object", "objects"], ["label", "labels"], ["sprite", "sprites"], ["html", "html"], ["light", "lights"],
  ["points", "points"], ["instanced", "instancedMeshes"], ["compute", "computeParticles"],
];
const SCENE_MOTION_PATHS: Record<string, string> = {
  "position.x": "x", "position.y": "y", "position.z": "z",
  "rotation.x": "rotationX", "rotation.y": "rotationY", "rotation.z": "rotationZ",
  "scale.x": "scaleX", "scale.y": "scaleY", "scale.z": "scaleZ",
};
const sceneMotionInstances = new WeakMap<any, Float32Array>();
const sceneMotionViews = new WeakMap<any, { view: any; seen: any }>();
// What the renderers build from a points layer's own arrays and keep on it.
const SCENE_MOTION_DERIVED = [["positions", "_cachedPos"], ["sizes", "_cachedSizes"], ["colors", "_cachedColors"]];

function sceneMotionReduced(): boolean {
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

// sceneMotionRecords indexes one record list of the state by ID.
function sceneMotionRecords(state: any, field: string): Map<string, any> {
  const list = state[field];
  if (list instanceof Map) return new Map(list);
  const out = new Map<string, any>();
  for (const record of Array.isArray(list) ? list : []) if (record && record.id) out.set(record.id, record);
  return out;
}

// sceneMotionTween moves record to patch and calls step after every frame of it.
function sceneMotionTween(state: any, kind: string, record: any, from: any, to: any, timing: any, step: any, waiting?: any) {
  if (!Array.isArray(state._transitions)) state._transitions = [];
  const delta = sceneTransitionBuildDelta(from, to, "");
  if (!delta) return step?.(true);
  sceneCancelEntryTransition(state, kind, record);
  state._transitions.push({
    key: sceneTransitionKey(kind, record), entry: record, target: to, delta, step, waiting,
    startTime: 0, duration: Math.max(1, timing.duration), easing: timing.easing,
  });
}

// sceneMotionExit starts the exit of a removed record. It returns false for a
// record that has none, which then goes at once.
function sceneMotionExit(state: any, kind: string, record: any, drop: () => void): boolean {
  if (record._motionExit) return true;
  const timing = sceneTransitionTimingForPhase(record, "out");
  const patch = sceneTransitionStatePatch(kind, record, "out") || sceneDefaultTransitionPatch(kind);
  if (!(timing.duration > 0) || !patch || sceneMotionReduced()) return false;
  record._motionExit = true;
  if ("opacity" in patch && !Number.isFinite(record.opacity)) record.opacity = 1;
  const full = sceneCloneData(record);
  record._motionSettled = sceneCloneTransitionData(kind, full);
  sceneMotionTween(state, kind, record, record._motionSettled,
    sceneCloneTransitionData(kind, sceneNormalizeEntryByKind(kind, patch, full)), timing,
    (done: boolean) => { if (done) drop(); });
  return true;
}

// Model records hold the meshes; a transition or a clip writes to them.
function sceneMotionModelApply(state: any, id: string, values: any) {
  for (const record of sceneModelRecords(state, id)) sceneApplyModelLivePatch(state, record, values);
}

function sceneMotionModelPose(model: any, keys: string[]): any {
  const out: any = {};
  const own = (key: string) => key === "opacity" ? sceneNumber(model.materialOverride?.opacity, 1) : key.startsWith("scale") ? 1 : 0;
  for (const key of keys) out[key] = sceneNumber(model[key], own(key));
  return out;
}

function sceneMotionModelTween(state: any, model: any, from: any, to: any, timing: any, done?: () => void) {
  const proxy = Object.assign({ id: model.id }, from);
  const apply = (finished: boolean) => {
    const values = Object.assign({}, proxy);
    delete values.id;
    sceneMotionModelApply(state, model.id, values);
    if (finished) done?.();
  };
  apply(false);
  // The meshes of a new model arrive after its file has loaded.
  sceneMotionTween(state, "model", proxy, from, to, timing, apply, () => !sceneModelRecords(state, model.id).length);
}

// sceneMotionModel plays a model's entry or exit transition.
function sceneMotionModel(state: any, model: any, phase: string, done?: () => void): boolean {
  const timing = sceneTransitionTimingForPhase(model, phase);
  const patch = sceneTransitionStatePatch("model", model, phase)
    || (timing.duration > 0 ? sceneDefaultTransitionPatch("model") : null);
  if (!patch || !(timing.duration > 0) || sceneMotionReduced()) return false;
  const settled = sceneMotionModelPose(model, Object.keys(patch).filter(key => Number.isFinite(patch[key])));
  const away = Object.assign({}, settled, patch);
  sceneMotionModelTween(state, model, phase === "in" ? away : settled, phase === "in" ? settled : away, timing, done);
  return true;
}

// sceneMotionModelUpdate eases a live patch in over the model's update timing.
function sceneMotionModelUpdate(state: any, record: any, patch: any): boolean {
  const timing = sceneTransitionTimingForPhase(record.model, "update");
  if (!(timing.duration > 0) || sceneMotionReduced()) return false;
  const keys = Object.keys(patch).filter(key => Number.isFinite(patch[key]));
  if (!keys.length) return false;
  const to: any = {};
  for (const key of keys) to[key] = patch[key];
  sceneMotionModelTween(state, record.model, sceneMotionModelPose(record.model, keys), to, timing);
  return true;
}

// sceneMotionPrime starts the entry transitions of the models a scene mounts with.
function sceneMotionPrime(state: any) {
  for (const model of state.models || []) sceneMotionModel(state, model, "in");
}

// sceneMotionWatch notes what the scene holds before a command batch. The
// returned function starts the transitions of what the batch added and removed.
function sceneMotionWatch(state: any, commands: any[]): () => void {
  // A command that creates a leaving record again starts from the settled
  // record, not from where the exit had brought it.
  const named = new Set(commands.flatMap(command => [command.objectId,
    ...Object.values(command.data || {}).flatMap((value: any) => Array.isArray(value) ? value.map(item => item?.id) : [])]));
  for (const [, field] of SCENE_MOTION_KINDS) {
    for (const [id, record] of sceneMotionRecords(state, field!)) {
      if (record._motionSettled && named.has(id)) sceneApplyTransitionPatch(record, record._motionSettled);
    }
  }
  const before = SCENE_MOTION_KINDS.map(([, field]) => sceneMotionRecords(state, field!));
  const models = sceneMotionRecords(state, "models"), environment = state.environment;
  return function() {
    const reduced = sceneMotionReduced();
    // A model's own meshes and lights follow the model, not their own records.
    const owners = [...models.keys(), ...sceneMotionRecords(state, "models").keys()];
    const owned = (id: string) => owners.some(owner => String(id).startsWith(owner + "/"));
    SCENE_MOTION_KINDS.forEach(function([kind, field], index) {
      const now = sceneMotionRecords(state, field!);
      for (const [key, record] of now) {
        const old = before[index]!.get(key);
        if (owned(key) || old && (old === record || !old._motionExit)) continue;
        sceneCancelEntryTransition(state, kind, record);
        sceneStartEntryTransition(state, kind, record, reduced, 0);
      }
      for (const [key, record] of before[index]!) {
        if (now.has(key) || owned(key)) continue;
        const drop = () => {
          const list = state[field!];
          if (list instanceof Map) { if (list.get(key) === record) list.delete(key); }
          else state[field!] = list.filter((item: any) => item !== record);
        };
        if (!sceneMotionExit(state, kind!, record, drop)) continue;
        if (state[field!] instanceof Map) state[field!].set(key, record);
        else state[field!] = (state[field!] || []).concat(record);
      }
    });
    const now = sceneMotionRecords(state, "models");
    for (const [id, model] of now) {
      const old = models.get(id);
      if (!old || old !== model && old._motionExit) sceneMotionModel(state, model, "in");
    }
    for (const [id, model] of models) {
      if (now.has(id) || model._motionExit?.over) continue; // back again, or its exit ended while the batch loaded
      // A move or a patch during the exit makes a new record, with the same exit in it.
      const exit = { over: false };
      const leaving = model._motionExit ? model : Object.assign({}, model, { _motionExit: exit });
      const started = model._motionExit || sceneMotionModel(state, leaving, "out", () => {
        exit.over = true;
        state.models = state.models.filter((item: any) => item._motionExit !== exit);
        sceneRehydrateModelsAfterCommand(state);
      });
      if (!started) continue;
      state.models = state.models.concat(leaving);
      sceneRehydrateModelsAfterCommand(state);
    }
    // An environment that a command empties plays its exit before it goes.
    const next = state.environment;
    if (next !== environment && environment && next && !next.specified && environment.specified) {
      if (sceneMotionExit(state, "environment", environment, () => {
        if (state.environment === environment) state.environment = next;
      })) state.environment = environment;
    }
  };
}

function sceneMotionQuat(x: number, y: number, z: number): number[] {
  const sx = Math.sin(x / 2), cx = Math.cos(x / 2), sy = Math.sin(y / 2), cy = Math.cos(y / 2), sz = Math.sin(z / 2), cz = Math.cos(z / 2);
  return [sx * cy * cz - cx * sy * sz, cx * sy * cz + sx * cy * sz, cx * cy * sz - sx * sy * cz, cx * cy * cz + sx * sy * sz];
}

function sceneMotionSlerp(a: number[], b: number[], t: number): number[] {
  let dot = a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]! + a[3]! * b[3]!;
  const sign = dot < 0 ? -1 : 1;
  dot *= sign;
  let from = 1 - t, to = t * sign;
  if (dot < 0.9995) {
    const angle = Math.acos(dot);
    from = Math.sin(from * angle) / Math.sin(angle);
    to = sign * Math.sin(t * angle) / Math.sin(angle);
  }
  const out = a.map((value, i) => value * from + b[i]! * to);
  const length = Math.hypot(...out) || 1;
  return out.map(value => value / length);
}

// sceneMotionSample reads one clip channel at time, or null for a channel this
// runtime cannot play.
function sceneMotionSample(channel: any, time: number): number[] | null {
  const { property, interpolation, times, values } = channel;
  const width = property === "rotation" && values.length === 4 * times.length ? 4 : 3;
  if (!["translation", "rotation", "scale"].includes(property) || (interpolation !== "LINEAR" && interpolation !== "STEP") ||
      !times.length || values.length !== width * times.length) return null;
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= time) lo = mid + 1;
    else hi = mid;
  }
  const a = Math.max(0, lo - 1), b = Math.min(lo, times.length - 1);
  const mix = interpolation === "STEP" || a === b ? 0 : (time - times[a]) / (times[b] - times[a]);
  const key = (i: number) => Array.from({ length: width }, (_, axis) => values[width * i + axis] as number);
  const from = key(a), to = key(b);
  return width === 4 ? sceneMotionSlerp(from, to, mix) : from.map((value, i) => value + mix * (to[i]! - value));
}

// sceneMotionPoses collects what moves each ID this frame: clip samples, which
// compose with the record's own transform, and timeline bindings, which are
// absolute values.
function sceneMotionPoses(state: any, seconds: number): Map<string, any> {
  const poses = new Map<string, any>();
  const pose = (id: any) => {
    // A clip can name a mesh by its place in the list.
    const key = typeof id === "number" ? "#" + id : String(id);
    let entry = poses.get(key);
    if (!entry) poses.set(key, entry = { set: {} });
    return entry;
  };
  for (const clip of Number.isFinite(seconds) && state.animations || []) {
    const time = clip.duration > 0 ? seconds % clip.duration : seconds;
    for (const channel of clip.channels) {
      const sample = sceneMotionSample(channel, time);
      if (sample) pose(channel.targetID)[channel.property] = sample;
    }
  }
  for (const [token, layer] of state._gosxMotionRuntimeBindings || []) {
    if (token === "clips") continue;
    for (const item of layer.values()) {
      if (item.binding.target !== "sceneNode") continue;
      const property = item.binding.property;
      pose(item.binding.node).set[SCENE_MOTION_PATHS[property] || property] = item.value;
    }
  }
  return poses;
}

// sceneMotionRotation turns a settled rotation by one sample: three values are
// Euler offsets, four are a quaternion.
function sceneMotionRotation(record: any, sample: number[]): number[] {
  const base = [record.rotationX || 0, record.rotationY || 0, record.rotationZ || 0];
  if (sample.length === 3) return base.map((value, i) => value + sample[i]!);
  const [ax, ay, az, aw] = sample as [number, number, number, number];
  const [bx, by, bz, bw] = sceneMotionQuat(base[0]!, base[1]!, base[2]!) as [number, number, number, number];
  const turned = sceneQuatToEulerXYZ(
    aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz);
  return [turned.x, turned.y, turned.z];
}

// sceneMotionValues is the fields a pose changes on a record.
function sceneMotionValues(record: any, pose: any): any {
  const out: any = {};
  if (pose.translation) {
    out.x = (record.x || 0) + pose.translation[0];
    out.y = (record.y || 0) + pose.translation[1];
    out.z = (record.z || 0) + pose.translation[2];
  }
  if (pose.rotation) [out.rotationX, out.rotationY, out.rotationZ] = sceneMotionRotation(record, pose.rotation);
  if (pose.scale) [out.scaleX, out.scaleY, out.scaleZ] = pose.scale;
  return Object.assign(out, pose.set);
}

// An instanced batch has no transform of its own, so its pose moves every
// instance about the batch's origin.
function sceneMotionInstanced(record: any, pose: any): any {
  const values = sceneMotionValues({}, pose);
  if (!Object.keys(values).some(key => key !== "opacity")) return values;
  const q = sceneMotionQuat(values.rotationX || 0, values.rotationY || 0, values.rotationZ || 0);
  const [x, y, z, w] = q as [number, number, number, number];
  const sx = values.scaleX ?? 1, sy = values.scaleY ?? 1, sz = values.scaleZ ?? 1;
  const m = [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + w * z) * sx, 2 * (x * z - w * y) * sx, 0,
    2 * (x * y - w * z) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + w * x) * sy, 0,
    2 * (x * z + w * y) * sz, 2 * (y * z - w * x) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    values.x || 0, values.y || 0, values.z || 0, 1,
  ];
  const source = record.transforms || [];
  let out = sceneMotionInstances.get(record);
  if (!out || out.length !== source.length) sceneMotionInstances.set(record, out = new Float32Array(source.length));
  let moved = false;
  for (let at = 0; at + 15 < source.length; at += 16) {
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      const value = Math.fround(m[r]! * source[at + c * 4] + m[4 + r]! * source[at + c * 4 + 1]
        + m[8 + r]! * source[at + c * 4 + 2] + m[12 + r]! * source[at + c * 4 + 3]);
      if (out[at + c * 4 + r] !== value) moved = true;
      out[at + c * 4 + r] = value;
    }
  }
  const revision = (record._motionRevision || 0) + (moved ? 1 : 0);
  record._motionRevision = revision;
  return {
    opacity: values.opacity ?? record.opacity, transforms: out, _cachedTransforms: null, static: false,
    _instanceStreamRevision: (record._instanceStreamRevision || 0) + revision,
  };
}

// sceneMotionGroups hands the clip poses of retained groups to the hierarchy as
// bindings, and returns how much each group fades what it holds.
function sceneMotionGroups(state: any, poses: Map<string, any>): (id: string) => number {
  const groups = new Map<string, any>((state.groups || []).map((group: any) => [group.id, group]));
  const entries = new Map();
  for (const group of groups.values()) {
    const pose = poses.get(group.id);
    if (!pose) continue;
    const values = sceneMotionValues(group, { translation: pose.translation, rotation: pose.rotation, scale: pose.scale, set: {} });
    for (const path in SCENE_MOTION_PATHS) {
      const value = values[SCENE_MOTION_PATHS[path]!];
      if (value !== undefined) entries.set(group.id + "|" + path, { binding: { target: "sceneNode", node: group.id, property: path }, value });
    }
  }
  if (entries.size) (state._gosxMotionRuntimeBindings ||= new Map()).set("clips", entries);
  else state._gosxMotionRuntimeBindings?.delete("clips");
  return function(id: string) {
    let opacity = 1;
    for (let group = groups.get(id), hops = 0; group && hops <= groups.size; group = groups.get(group.parentNode), hops++) {
      opacity *= poses.get(group.id)?.set.opacity ?? 1;
    }
    return opacity;
  };
}

// sceneMotionView returns the posed form of a points layer. It is the same
// object every frame, because the renderers keep GPU buffers on it: a new object
// each frame would allocate new buffers each frame.
function sceneMotionView(record: any, values: any): any {
  let held = sceneMotionViews.get(record);
  if (!held) sceneMotionViews.set(record, held = { view: {}, seen: {} });
  const { view, seen } = held, next = { ...record, ...values };
  for (const key in seen) if (!(key in next)) delete view[key];
  for (const [input, cache] of SCENE_MOTION_DERIVED) if (seen[input!] !== next[input!]) delete view[cache!];
  for (const key in next) if (seen[key] !== next[key] || !(key in view)) view[key] = next[key];
  held.seen = next;
  return view;
}

// sceneMotionPoser prepares one frame and returns the function that poses a
// record list. A list that nothing moves comes back unchanged.
function sceneMotionPoser(state: any, seconds: number): (kind: string, list: any[]) => any[] {
  const poses = sceneMotionPoses(state, seconds);
  const fade = sceneMotionGroups(state, poses);
  for (const model of state.models || []) {
    const pose = poses.get(model.id);
    if (pose) sceneMotionModelApply(state, model.id, sceneMotionValues(model, pose));
  }
  return function(kind: string, list: any[]): any[] {
    let out = list;
    const posed = kind === "object" ? (state._posed = new Map()) : null;
    for (let i = 0; i < (list ? list.length : 0); i++) {
      const record = list[i];
      const pose = poses.size ? poses.get(String(record.id)) || record.lodGroup && poses.get(record.lodGroup)
        || kind === "object" && poses.get("#" + i) : null;
      const opacity = record.parentNode ? fade(record.parentNode) : 1;
      if (!pose && opacity === 1) continue;
      // Follow groups read the whole pose. Timeline bindings reach the drawn
      // meshes later, through the track adapter.
      if (pose) posed?.set(record.id, { ...record, ...sceneMotionValues(record, pose) });
      const own = pose && kind === "object" ? { ...pose, set: {} } : pose;
      const values = !own ? {} : kind === "instanced" ? sceneMotionInstanced(record, own) : sceneMotionValues(record, own);
      if (opacity !== 1) values.opacity = (values.opacity ?? record.opacity ?? 1) * opacity;
      if (!Object.keys(values).length) continue;
      if (out === list) out = list.slice();
      if (values.opacity < 1 && (!record.blendMode || record.blendMode === "opaque")) values.blendMode = "alpha";
      if (values.opacity < 1 && record.renderPass === "opaque" && !(record.alphaCutoff > 0) && sceneIsModelPart(state, record)) {
        Object.assign(values, { renderPass: "alpha", depthWrite: undefined, _rigidMaterialProfileStable: false });
      }
      out[i] = kind === "points" ? sceneMotionView(record, values) : { ...record, ...values };
    }
    return out;
  };
}

function sceneModelObjects(state: any, id: string): any[] {
  return Array.from<any>(state.objects?.values() || []).filter(object => String(object.id).startsWith(id + "/"));
}

// An imported part has a render pass from its file, which its opacity can change.
function sceneIsModelPart(state: any, record: any): boolean {
  const id = String(record.id);
  return id.includes("/") && [state.models, state.instancedGLBMeshes].some(list => (list || []).some((model: any) => model?.id && id.startsWith(model.id + "/")));
}

// sceneWriteMaterialValues writes values where the record's shader reads them:
// uniforms for a shader of its own, else the standard material fields.
function sceneWriteMaterialValues(state: any, record: any, values: any) {
  if (record.shaderBackend || record.customVertex || record.customFragment || record.customVertexWGSL || record.customFragmentWGSL
      || record.materialKind === "custom" || record.kind === "custom") {
    // The bag is written in place, but model instances start out sharing one.
    if (record._ownUniforms !== record.customUniforms || !record.customUniforms) {
      record._ownUniforms = record.customUniforms = Object.assign({}, record.customUniforms);
    }
    Object.assign(record.customUniforms, values);
  } else {
    for (const name of ["color", "emissive", "roughness", "metalness", "opacity"]) {
      let value = values[name];
      if (value === undefined) continue;
      // A number is the glow's strength. A color is its color, which renderers
      // read as three numbers that may exceed 1.
      if (name === "emissive" && typeof value !== "number") {
        record.emissiveColor = (typeof value === "string" ? sceneColorRGBA(value, [1, 1, 1, 1]) : value).slice(0, 3);
        continue;
      }
      if (Array.isArray(value)) {
        value = "#" + value.slice(0, 3).map(part => Math.round(Math.min(1, Math.max(0, part)) * 255).toString(16).padStart(2, "0")).join("");
      }
      if (name === "opacity" && sceneIsModelPart(state, record)) {
        sceneSetModelPartLook(record, { opacity: value });
        continue;
      }
      record[name] = value;
      if (name === "opacity" && value < 1 && (!record.blendMode || record.blendMode === "opaque")) record.blendMode = "alpha";
    }
  }
  sceneMotionRevise(record);
}

// Imported records keep a cached material profile until they are marked.
function sceneMotionRevise(record: any) {
  record._rigidMaterialProfileStable = false;
  record._matRev = ~~record._matRev + 1;
}

// sceneMotionMaterial writes one animated material value. It returns false for
// a target whose values the caller keeps in a uniform bag: a post pass, a
// particle system or a named material.
function sceneMotionMaterial(state: any, ref: string, name: string, value: any): boolean {
  const colon = ref.indexOf(":");
  const prefix = colon < 0 ? "" : ref.slice(0, colon), id = ref.slice(colon + 1);
  let records: any[];
  if (!prefix) records = [state.objects?.get(ref)];
  else if (prefix === "instanced") records = [sceneFindById(state.instancedMeshes, id)];
  else if (prefix === "points") records = [sceneFindById(state.points, id)];
  else if (prefix === "model") records = sceneModelObjects(state, id);
  else return false;
  let written = false;
  for (const record of records) {
    if (!record) continue;
    const named = record.material && sceneMaterialLookup(state).get(record.material);
    sceneWriteMaterialValues(state, named || record, { [name]: value });
    // The drawn record must rebuild its profile when its named material changed.
    if (named) sceneMotionRevise(record);
    written = true;
  }
  return written;
}

// sceneMotionPatchUniforms carries a uniform patch to the records that are
// drawn when the addressed one is not. It returns how many it reached.
function sceneMotionPatchUniforms(state: any, patch: any, uniforms: any, matched: number): number {
  const id = String(patch.id), attachment = typeof patch.attachment === "string" ? patch.attachment : "";
  let records: any[] = [];
  if (patch.target === "model" || patch.target === "instancedGLB") {
    records = sceneModelObjects(state, id).filter((object: any) =>
      attachment ? object._attachment === attachment : !object._attachmentMaterial);
  } else if (patch.target === "object" || patch.target === "material") {
    // A node's own material has no entry in the named table, and a visual look
    // addresses it by the node's ID.
    for (const field of ["objects", "instancedMeshes", "points", "computeParticles"]) {
      for (const record of sceneMotionRecords(state, field).values()) {
        if (record.id === id || patch.target === "material" && record.material === id) records.push(record);
      }
    }
    if (!records.length && patch.target === "object") records = sceneModelObjects(state, id);
  } else if (patch.target === "instancedMesh" || patch.target === "points") {
    records = [sceneFindById(state[patch.target === "points" ? "points" : "instancedMeshes"], id)].filter(Boolean);
  }
  for (const record of records) sceneWriteMaterialValues(state, record, uniforms);
  return matched ? 0 : records.length ? 1 : 0;
}

const SCENE_MOTION_NODES: Record<string, string> = {
  group: "groups", mesh: "objects", points: "points", instancedMesh: "instancedMeshes", compute: "computeParticles", sprite: "sprites", label: "labels", html: "html",
};

// sceneMotionCanonical gives canonical IR (scene.LowerScene3D) the record lists
// every other payload has: each node's material fields, its own fields, its
// transform and its ID. It returns null when there is no node to turn.
function sceneMotionCanonical(props: any): any {
  const scene = props?.scene || props;
  if (!scene?.nodes?.length) return null;
  const out = Object.assign({}, scene);
  for (const node of scene.nodes) {
    const key = Object.keys(SCENE_MOTION_NODES).find(name => node[name]);
    if (!key) continue;
    const body = node[key], field = key === "mesh" && body.src ? "models" : SCENE_MOTION_NODES[key]!;
    const material = key === "mesh" || key === "instancedMesh" ? scene.materials?.[node.materialIndex || 0] : null;
    const { kind, name: _name, ...look } = material || {};
    out[field] = (out[field] || []).concat({ ...look, ...(kind && { materialKind: kind }), ...body, ...node.transform, id: node.id });
  }
  return props.scene ? Object.assign({}, props, { scene: out }) : out;
}

(window as any).__gosx_scene3d_motion_api = {
  canonical: sceneMotionCanonical,
  watch: sceneMotionWatch, poser: sceneMotionPoser, prime: sceneMotionPrime, material: sceneMotionMaterial,
  modelUpdate: sceneMotionModelUpdate, patchUniforms: sceneMotionPatchUniforms,
};
