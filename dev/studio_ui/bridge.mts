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
  const undoStack = [], redoStack = [];
  const cloneCommand = command => ({ ...command, ...(command.data ? { data: { ...command.data } } : {}) });
  function dispatch(commands) {
    const mount = mountFor(snapshot());
    if (!mount) throw new Error('Scene mount unavailable');
    const send = win.__gosx?.scene3d?.dispatchCommands;
    if (typeof send !== 'function') throw new Error('Scene command API unavailable');
    return Promise.resolve(send.call(win.__gosx.scene3d, mount, commands)).then(response => {
      if (response && (response.ok === false || response.applied === false)) throw new Error('Scene command rejected');
      return true;
    });
  }
  function action(forward, inverse) {
    const task = tail.then(() => dispatch([forward]).then(() => {
      undoStack.push({ forward: cloneCommand(forward), inverse: cloneCommand(inverse) });
      redoStack.length = 0;
      return true;
    }));
    tail = task.catch(() => {});
    return task;
  }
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
    return Promise.resolve().then(() => editNow(nodeId, field, value));
  }
  function editNow(nodeId, field, value) {
    const mount = mountFor(snapshot()), state = mount && mount.__gosxScene3DState;
    if (!mount || !state) throw new Error('Scene mount unavailable');
    const row = rows().find(r => r.id === String(nodeId));
    if (!row || !Object.hasOwn(row.fields, field)) throw new Error(`Unsupported scene field: ${field}`);
    if (!(finite(value) || typeof value === 'boolean' || typeof value === 'string' || vector(value))) throw new Error('Invalid field value');
    const prior = row.fields[field];
    if (Array.isArray(prior) ? !vector(value) : typeof prior !== typeof value) throw new Error('Invalid scene field type');
    const data = {[field]: copy(value)};
    const command = row.group === 'objects'
      ? {kind: /^(x|y|z|position|rotation[XYZ]?|scale[XYZ]?)$/.test(field) ? 2 : 3, objectId: row.id, data}
      : row.group === 'lights' ? {kind: 4, objectId: row.id, data}
        : row.group === 'models' ? {kind: 16, data: {models: (state.models || []).map((m, i) => m && String(m.id ?? `models-${i}`) === row.id ? {...m, ...data} : m)}}
          : row.group === 'instancedMeshes' ? {kind: 8, data: {instancedMeshes: (state.instancedMeshes || []).map((m, i) => m && String(m.id || `instancedMeshes-${i}`) === row.id ? {...m, ...data} : m)}}
            : null;
    if (!command) throw new Error(`Unsupported scene group: ${row.group}`);
    const inverse = row.group === 'objects' || row.group === 'lights'
      ? {...command, data: {[field]: copy(prior)}}
      : {...command, data: row.group === 'models'
        ? {models: copy(state.models || [])} : {instancedMeshes: copy(state.instancedMeshes || [])}};
    return action(command, inverse);
  }
  function hierarchyAction(operation, node, parentId) {
    if (typeof node === 'string') node = { id: node };
    if (!node || typeof node !== 'object' || typeof node.id !== 'string' || !node.id) throw new TypeError('invalid hierarchy node');
    const source = node.source ?? node.sourcePosition ?? node.sourceCoordinates;
    const sourceInfo = source && typeof source.file === 'string'
      ? { file: source.file, line: source.line, column: source.column } : undefined;
    const data = { operation, node: { ...node }, ...(parentId !== undefined ? { parentId } : {}), ...(sourceInfo ? { source: sourceInfo } : {}) };
    const command = { kind: 1, objectId: node.id, data };
    const inverse = { kind: 1, objectId: node.id, data: { ...data, operation: operation === 'add' ? 'remove' : operation === 'remove' ? 'add' : 'reparent', ...(operation === 'reparent' ? { parentId: node.parentId ?? null } : {}) } };
    return action(command, inverse);
  }
  function materialEdit(nodeId, material) {
    if (typeof nodeId !== 'string' || !nodeId || !material || typeof material !== 'object' || Array.isArray(material)) throw new TypeError('invalid material edit');
    const row = rows().find(item => item.id === nodeId);
    const prior = row ? Object.fromEntries(Object.keys(material).filter(key => Object.hasOwn(row.fields, key)).map(key => [key, copy(row.fields[key])])) : {};
    if (Object.keys(prior).length !== Object.keys(material).length) throw new Error(`Unsupported material field for ${nodeId}`);
    const source = row.source ? { source: { ...row.source } } : {};
    return action({ kind: 3, objectId: nodeId, data: { ...material, ...source } }, { kind: 3, objectId: nodeId, data: { ...prior, ...source } });
  }
  function historyStep(from, to) {
    const task = tail.then(() => {
      const entry = from[from.length - 1];
      if (!entry) return false;
      return dispatch([cloneCommand(entry.inverse)]).then(() => { from.pop(); to.push(entry); return true; });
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
    add: node => hierarchyAction('add', node),
    remove: node => hierarchyAction('remove', node),
    reparent(node, parentId) { return hierarchyAction('reparent', typeof node === 'string' ? { id: node } : node, parentId); },
    editMaterial: materialEdit,
    undo() { return historyStep(undoStack, redoStack); },
    redo() {
      const task = tail.then(() => {
        const entry = redoStack[redoStack.length - 1];
        if (!entry) return false;
        return dispatch([cloneCommand(entry.forward)]).then(() => { redoStack.pop(); undoStack.push(entry); return true; });
      });
      tail = task.catch(() => {});
      return task;
    },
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
