import {parseScenePatch} from './presets.mts';
import {projectPath} from './project.mts';

const MAX_BYTES = 1024 * 1024;
const byteLength = text => new TextEncoder().encode(text).length;
const safeKeyPart = value => {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) throw new TypeError('Invalid session scope');
  return value;
};

export function sessionStore(storage, projectPathValue, sceneId) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') throw new TypeError('Invalid storage');
  const path = safeKeyPart(projectPathValue), scene = safeKeyPart(sceneId);
  const key = `gosx:studio:session:${encodeURIComponent(path)}:${encodeURIComponent(scene)}`;
  return {
    save(serializedScenePatchText) {
      const patch = parseScenePatch(serializedScenePatchText);
      if (patch.sceneId !== scene || byteLength(serializedScenePatchText) > MAX_BYTES) throw new TypeError('Session patch does not match scene');
      storage.setItem(key, serializedScenePatchText);
    },
    load() {
      const text = storage.getItem(key);
      if (text === null) return null;
      if (typeof text !== 'string' || byteLength(text) > MAX_BYTES) throw new TypeError('Invalid stored session size');
      const patch = parseScenePatch(text);
      if (patch.sceneId !== scene) throw new TypeError('Stored session does not match scene');
      return text;
    },
    clear() { storage.removeItem(key); },
  };
}

const htmlEscape = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const scriptJSON = value => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function buildPreviewBundle({projectPath: projectPathValue, sceneId, patch, title}) {
  const id = safeKeyPart(sceneId);
  const path = projectPath(projectPathValue, 'https://gosx.invalid');
  if (path === '/') throw new TypeError('Invalid project path');
  const text = typeof patch === 'string' ? patch : JSON.stringify(patch);
  const validated = parseScenePatch(text);
  if (validated.sceneId !== id) throw new TypeError('Patch scene does not match preview');
  const payload = scriptJSON(validated);
  const frame = htmlEscape(path);
  const heading = htmlEscape(title || 'Scene preview');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${heading}</title><style>html,body{margin:0;height:100%;font:14px sans-serif}header{padding:8px}iframe{width:100%;height:calc(100% - 42px);border:0}</style></head><body><header>${heading}</header><iframe id="preview" title="${heading}" src="${frame}" sandbox="allow-scripts allow-same-origin"></iframe><p id="status" role="status">Loading scene…</p><script type="module">import {openScene} from '/gosx/dev/studio/bridge.mjs';
const patch=${payload};
const status=document.getElementById('status');
const frame=document.getElementById('preview');
frame.addEventListener('load',async()=>{try{const api=openScene(frame.contentWindow,patch.sceneId);if(!api){status.textContent='Scene runtime or debug API is unavailable.';return;}for(const edit of patch.edits){const row=api.rows().find(item=>item.id===edit.nodeId);if(!row||!Object.hasOwn(row.fields,edit.field)){status.textContent='Patch target is missing: '+edit.nodeId+'.';return;}await api.edit(edit.nodeId,edit.field,edit.value);}if(patch.tracks.length)status.textContent='Scene loaded; playback tracks are available in the session patch.';else status.remove();}catch(error){status.textContent='Preview could not apply patch: '+String(error?.message||error);}}, {once:true});
</script></body></html>`;
}
