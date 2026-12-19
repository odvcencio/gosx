const finite = value => typeof value === 'number' && Number.isFinite(value);
const vector = value => {
  if (Array.isArray(value) && value.length >= 3 && value.slice(0, 3).every(finite)) return value.slice(0, 3);
  if (value && finite(value.x) && finite(value.y) && finite(value.z)) return [value.x, value.y, value.z];
  return null;
};
const copy = value => Array.isArray(value) ? value.slice() : value;

export function openScene(win, id = '') {
  if (!win || !win.__gosx_scene3d_debug) return null;
  const api = win.__gosx_scene3d_debug;
  if (typeof api.listSurfaces !== 'function' || typeof api.inspect !== 'function') return null;
  let listed;
  try { listed = api.listSurfaces(); } catch { return null; }
  if (!Array.isArray(listed) || !listed.length) return null;
  const surfaces = listed.filter(s => s && typeof s.id === 'string').map(s => ({id: s.id}));
  const selected = id || surfaces[0]?.id;
  if (!selected || !surfaces.some(s => s.id === selected)) return null;
  const snapshot = () => { try { return api.inspect(selected); } catch { return null; } };
  const mountFor = snap => {
    const doc = win.document;
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const mounts = Array.from(doc.querySelectorAll('[data-gosx-scene3d-backend]'));
    if (!snap) return null;
    if (snap.mountID) return mounts.find(m => m.id === snap.mountID) || null;
    return mounts.find(m => m.id === selected) || (surfaces.length === 1 && mounts.length === 1 ? mounts[0] : null);
  };
  let tail = Promise.resolve();
  function rows() {
    const snap = snapshot(), mount = mountFor(snap), state = mount && mount.__gosxScene3DState;
    if (!state) return [];
    const result = [];
    const add = (raw, group, kind, key, identity) => {
      if (!raw || typeof raw !== 'object') return;
      const nodeId = raw.id ?? identity ?? key;
      if (nodeId == null) return;
      const fields = {};
      for (const axis of ['x', 'y', 'z']) if (finite(raw[axis])) fields[axis] = raw[axis];
      const pos = vector(raw.position);
      if (pos) fields.position = pos;
      for (const field of ['rotation', 'scale']) { const v = vector(raw[field]); if (v) fields[field] = v; }
      for (const field of ['visible','roughness','metalness','parallaxScale','intensity','emissive','opacity','diffuseTransmission','rotationX','rotationY','rotationZ','scaleX','scaleY','scaleZ','scale']) {
        if (typeof raw[field] === 'boolean' || finite(raw[field])) fields[field] = raw[field];
      }
      if (typeof raw.color === 'string') fields.color = raw.color;
      const source = raw.source || raw.sourcePosition || raw.sourceCoordinates;
      const sourcePos = source && typeof source.file==='string' ? {file:source.file,line:source.line,column:source.column} : null;
      result.push({id: String(nodeId), name: String(raw.name || nodeId), kind: raw.kind || kind,
        group, fields, ...(sourcePos ? {source: sourcePos} : {})});
    };
    const eachMap = (map, group, kind) => {
      if (map && typeof map.forEach === 'function') map.forEach((v, k) => add(v, group, kind, k));
      else if (map && typeof map === 'object') Object.keys(map).forEach(k => add(map[k], group, kind, k));
    };
    eachMap(state.objects, 'objects', 'object'); eachMap(state.lights, 'lights', 'light');
    for (const [key, group, kind] of [['models','models','model'],['instancedMeshes','instancedMeshes','instancedMesh']])
      if (Array.isArray(state[key])) state[key].forEach((v, i) => add(v, group, kind, i, v?.id || `${key}-${i}`));
    return result;
  }
  function edit(nodeId, field, value) {
    const task = tail.then(async () => {
      const mount = mountFor(snapshot()), state = mount && mount.__gosxScene3DState;
      if (!mount || !state) throw new Error('Scene mount unavailable');
      const row = rows().find(r => r.id === String(nodeId));
      if (!row || !Object.hasOwn(row.fields, field)) throw new Error(`Unsupported scene field: ${field}`);
      if (!(finite(value) || typeof value === 'boolean' || typeof value === 'string' || vector(value))) throw new Error('Invalid field value');
      const prior = row.fields[field];
      if (Array.isArray(prior) ? !vector(value) : typeof prior !== typeof value) throw new Error('Invalid scene field type');
      const data = {[field]: copy(value)};
      let command;
      if (row.group === 'objects') command = {kind: /^(x|y|z|position|rotation[XYZ]?|scale[XYZ]?)$/.test(field) ? 2 : 3, objectId: row.id, data};
      else if (row.group === 'lights') command = {kind: 4, objectId: row.id, data};
      else if (row.group === 'models') {
        const models = (state.models || []).map((m,i) => m && String(m.id ?? `models-${i}`) === row.id ? {...m, ...data} : m);
        command = {kind: 16, data: {models}};
      } else if (row.group === 'instancedMeshes') {
        const meshes = (state.instancedMeshes || []).map((m, i) => m && String(m.id || `instancedMeshes-${i}`) === row.id ? {...m, ...data} : m);
        command = {kind: 8, data: {instancedMeshes: meshes}};
      } else throw new Error(`Unsupported scene group: ${row.group}`);
      const dispatch = win.__gosx?.scene3d?.dispatchCommands;
      if (typeof dispatch !== 'function') throw new Error('Scene command API unavailable');
      const response = await dispatch.call(win.__gosx.scene3d, mount, [command]);
      if (response && (response.ok === false || response.applied === false)) throw new Error('Scene command rejected');
      return true;
    });
    tail = task.catch(() => {});
    return task;
  }
  return {
    id: selected, surfaces, rows,
    telemetry() {
      const snap = snapshot(), mount = mountFor(snap);
      const tel = typeof win.__gosx_scene3d_telemetry === 'function' ? win.__gosx_scene3d_telemetry(mount) : null;
      return {snapshot: snap, telemetry: tel, stats: mount?.__gosxScene3DWebGPUStats || null};
    },
    edit,
    canSeek() { return typeof mountFor(snapshot())?.__gosxScene3DHandle?.setAnimationClock === 'function'; },
    seek(seconds) {
      if (!finite(seconds) || seconds<0) throw new RangeError('Invalid animation time');
      const handle=mountFor(snapshot())?.__gosxScene3DHandle;
      if (!handle?.setAnimationClock) throw new Error('Seek is not supported by the current mount');
      return handle.setAnimationClock({timeSeconds:seconds,paused:true});
    },
    debug(view) {
      const mount=mountFor(snapshot());
      const control=mount?.querySelector?.('select[aria-label="Render buffer"]');
      if (!control || !Array.from(control.options).some(o=>o.value===view))
        throw new Error('Enable the Scene3D inspector on this surface to view render buffers');
      control.value=view;
      control.dispatchEvent(new win.Event('change',{bubbles:true}));
    },
    spatial() {
      const state=mountFor(snapshot())?.__gosxScene3DState;
      return {physics:state?.physics,colliders:state?.colliders,navmesh:state?.navmesh??state?.navMesh,agents:state?.agents};
    },
  };
}
