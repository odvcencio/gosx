const VECTOR_FIELDS = {
  x: ['position', 0], y: ['position', 1], z: ['position', 2],
  rotationX: ['rotation', 0], rotationY: ['rotation', 1], rotationZ: ['rotation', 2],
  scaleX: ['scale', 0], scaleY: ['scale', 1], scaleZ: ['scale', 2],
};
const FIELD_NAMES = new Map(Object.entries({
  position: 'Position', rotation: 'Rotation', scale: 'Scale', color: 'Color', opacity: 'Opacity',
  visible: 'Visible', roughness: 'Roughness', metalness: 'Metalness', parallaxScale: 'ParallaxScale',
  diffuseTransmission: 'DiffuseTransmission', intensity: 'Intensity', emissive: 'Emissive',
}));
const finite = n => typeof n === 'number' && Number.isFinite(n);
const fail = message => { throw new Error(message); };

export function projectPath(input, origin) {
  try {
    const base = new URL(origin);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) return '/';
    const url = new URL(input || '/', base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin !== base.origin) return '/';
    let decoded = url.pathname;
    for (let i = 0; i < 3; i++) {
      try { const next = decodeURIComponent(decoded); if (next === decoded) break; decoded = next; } catch { return '/'; }
    }
    if (/^\/gosx\/dev\/studio(?:\/|$)/i.test(decoded)) return '/';
    return `${url.pathname}${url.search}${url.hash}` || '/';
  } catch { return '/'; }
}

export function sourceBatch(rows, edits, defaultFile = '') {
  if (!Array.isArray(rows) || !Array.isArray(edits)) fail('Invalid Studio source edits');
  const byId = new Map(rows.filter(r => r && r.id != null).map(r => [String(r.id), r]));
  const output = [], grouped = new Map();
  const safeFile = file => typeof file === 'string' && file.length > 0 && !file.includes('\\') && !file.startsWith('/') && !file.split('/').includes('..') && !file.split('/').includes('.') && /\.(?:gsx|go)$/i.test(file);
  for (const edit of edits) {
    if (!edit || typeof edit.nodeId !== 'string' || typeof edit.field !== 'string' || !Object.hasOwn(edit, 'expected') || !Object.hasOwn(edit, 'value')) fail('Invalid Studio history edit');
    const row = byId.get(edit.nodeId);
    if (!row) fail(`Studio source target not found: ${edit.nodeId}`);
    const file = row.source?.file || defaultFile;
    if (!safeFile(file)) fail(`Unsupported or unsafe source file: ${file || '(missing)'}`);
    const location = {file, nodeId: edit.nodeId, ...(Number.isInteger(row.source?.line) && row.source.line > 0 ? {line: row.source.line} : {}), ...(Number.isInteger(row.source?.column) && row.source.column > 0 ? {column: row.source.column} : {})};
    if (VECTOR_FIELDS[edit.field]) {
      const [vectorName, index] = VECTOR_FIELDS[edit.field];
      if (!finite(edit.expected) || !finite(edit.value)) fail(`Invalid vector component: ${edit.field}`);
      const key = `${edit.nodeId}\0${vectorName}\0${file}`;
      let item = grouped.get(key);
      if (!item) {
        const current = row.fields?.[vectorName];
        const vector = Array.isArray(current) && current.length === 3 && current.every(finite) ? current.slice() : [0, 0, 0];
        const scalarNames = vectorName === 'position' ? ['x', 'y', 'z'] : vectorName === 'rotation' ? ['rotationX', 'rotationY', 'rotationZ'] : ['scaleX', 'scaleY', 'scaleZ'];
        for (let i = 0; i < 3; i++) if (finite(row.fields?.[scalarNames[i]])) vector[i] = row.fields[scalarNames[i]];
        item = {...location, field: FIELD_NAMES.get(vectorName), kind: 'vector3', expected: vector.slice(), value: vector.slice(), touched: new Set()};
        grouped.set(key, item); output.push(item);
      }
      if (!item.touched.has(index) && item.expected[index] !== edit.expected) fail(`Studio source conflict in ${edit.field}`);
      item.touched.add(index); item.value[index] = edit.value;
      continue;
    }
    const field = FIELD_NAMES.get(edit.field);
    if (!field) fail(`Unsupported Studio source field: ${edit.field}`);
    output.push({...location, field, expected: edit.expected, value: edit.value});
  }
  return {edits: output.map(({touched, ...edit}) => edit)};
}

export async function saveSource(rows, edits, defaultFile = '', fetcher = fetch) {
  const batch = sourceBatch(rows, edits, defaultFile);
  if (!batch.edits.length) fail('No Studio source edits to save');
  let response;
  try { response = await fetcher('/gosx/dev/studio', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(batch)}); }
  catch (error) { fail(error?.message || 'Could not save Studio source'); }
  let data;
  try { data = await response.json(); } catch { fail('Studio source server returned an invalid response'); }
  if (!response.ok || data?.ok === false) fail(data?.error || `Studio source save failed (${response.status})`);
  if (!data || data.ok !== true || !Array.isArray(data.results) || data.results.length !== batch.edits.length || data.results.some(r => !r || r.ok !== true)) fail('Studio source server returned a malformed response');
  return data;
}
