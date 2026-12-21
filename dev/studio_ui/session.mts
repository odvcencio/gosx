import {parseScenePatch} from './presets.mts';
import {projectPath} from './project.mts';
import {sample} from './tracks.mts';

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

export function evaluateTracks(tracks, seconds) {
  if (!Number.isFinite(seconds) || !Array.isArray(tracks)) return [];
  return tracks.flatMap(track => {
    const value = sample(track.keys || [], seconds, track.mode || 'linear');
    return value === null ? [] : [{nodeId: track.nodeId, field: track.field, value}];
  });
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
frame.addEventListener('load',async()=>{try{const api=openScene(frame.contentWindow,patch.sceneId);if(!api){status.textContent='Scene runtime or debug API is unavailable.';return;}for(const edit of patch.edits){const row=api.rows().find(item=>item.id===edit.nodeId);if(!row||!Object.hasOwn(row.fields,edit.field)){status.textContent='Patch target is missing: '+edit.nodeId+'.';return;}await api.edit(edit.nodeId,edit.field,edit.value);}if(patch.tracks.length){const end=Math.max(6,...patch.tracks.flatMap(track=>track.keys.map(key=>key.time)));const started=performance.now();const sample=(keys,time,mode)=>{if(!keys.length)return null;if(time<=keys[0].time)return keys[0].value;const last=keys[keys.length-1];if(time>=last.time)return last.value;let i=0,hi=keys.length-1;while(hi-i>1){const mid=(hi+i)>>>1;if(keys[mid].time<=time)i=mid;else hi=mid;}const a=keys[i],b=keys[i+1];if(mode==='step')return a.value;const span=b.time-a.time,t=(time-a.time)/span;if(mode!=='smooth')return a.value+(b.value-a.value)*t;const slope=(b.value-a.value)/span,tangent=index=>{if(index===0||index===keys.length-1)return slope;const left=(keys[index].value-keys[index-1].value)/(keys[index].time-keys[index-1].time),right=(keys[index+1].value-keys[index].value)/(keys[index+1].time-keys[index].time);if(left*right<=0)return 0;const h0=keys[index].time-keys[index-1].time,h1=keys[index+1].time-keys[index].time,w1=2*h1+h0,w2=h1+2*h0;return(w1+w2)/(w1/left+w2/right);};let m0=tangent(i),m1=tangent(i+1);if(slope===0)m0=m1=0;else{const alpha=m0/slope,beta=m1/slope,magnitude=alpha*alpha+beta*beta;if(magnitude>9){const scale=3/Math.sqrt(magnitude);m0=scale*alpha*slope;m1=scale*beta*slope;}}const t2=t*t,t3=t2*t,result=(2*t3-3*t2+1)*a.value+(t3-2*t2+t)*span*m0+(-2*t3+3*t2)*b.value+(t3-t2)*span*m1;return Math.max(Math.min(a.value,b.value),Math.min(Math.max(a.value,b.value),result));};const tick=async now=>{const time=Math.min(end,(now-started)/1000);await Promise.all(patch.tracks.map(track=>{const value=sample(track.keys,time,track.mode);return value===null?null:api.edit(track.nodeId,track.field,value);}));if(time<end)setTimeout(()=>requestAnimationFrame(tick),33);else status.remove();};await tick(started);}else status.remove();}catch(error){status.textContent='Preview could not apply patch: '+String(error?.message||error);}}, {once:true});
</script></body></html>`;
}
