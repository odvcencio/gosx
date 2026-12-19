import type { ParsedSplatCloud } from './splat-ply.js';

export const STREAM_SPLAT_BYTES = 256;
export interface SplatStreamPage {
  id: number; offset: number; count: number; min: [number, number, number]; max: [number, number, number];
  shScale: number; children: number[];
}
export interface SplatStreamManifest { version: number; count: number; pages: SplatStreamPage[] }

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const f32 = (n: unknown): n is number => finite(n) && Math.abs(n) <= 3.4028234663852886e38;
export function validateSplatManifest(value: unknown): SplatStreamManifest {
  const bad = (): never => { throw new Error('invalid splat stream manifest'); };
  if (!value || typeof value !== 'object') return bad();
  const m = value as any;
  if (m.version !== 1 || !Number.isSafeInteger(m.count) || m.count < 0 || (m.pages !== null && !Array.isArray(m.pages)) || (m.pages?.length ?? 0) > 65536 || m.count > 65536 * 65536) return bad();
  const rawPages = m.pages ?? [];
  if ((m.count === 0) !== (rawPages.length === 0)) return bad();
  let offset = 0;
  const pages: SplatStreamPage[] = rawPages.map((raw: any) => raw && typeof raw === 'object' ? ({ ...raw, children: raw.children ?? [] }) : raw);
  const seen = new Uint8Array(pages.length);
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!;
    if (!p || p.id !== i || p.offset !== offset || !Number.isSafeInteger(p.count) || p.count <= 0 || p.count > 65536 || !Array.isArray(p.children) || p.children.length > 2 || !Array.isArray(p.min) || !Array.isArray(p.max) || p.min.length !== 3 || p.max.length !== 3 || !f32(p.shScale * 127) || !f32(p.shScale) || p.shScale < 0) return bad();
    for (let a = 0; a < 3; a++) if (!f32(p.min[a]) || !f32(p.max[a]) || p.min[a]! > p.max[a]!) return bad();
    if (i === 0) seen[0] = 1;
    if (!seen[i]) return bad();
    offset += p.count * 48;
    for (const c of p.children) {
      if (!Number.isInteger(c) || c <= i || c >= pages.length || seen[c]) return bad();
      seen[c] = 1;
      const q = pages[c];
      if (!q || !Array.isArray(q.min) || !Array.isArray(q.max)) return bad();
      for (let a = 0; a < 3; a++) if (p.min[a]! > q.min[a]! || p.max[a]! < q.max[a]!) return bad();
    }
  }
  if (offset !== m.count * 48) return bad();
  return { version: 1, count: m.count, pages };
}

export function selectSplatPages(manifest: SplatStreamManifest, camera: ArrayLike<number>, budgetBytes: number, pixelsPerRadian: number, minPixelRadius: number, visible?: (p: SplatStreamPage) => boolean, maxPages = Infinity): number[] {
  const pages = manifest.pages;
  if (!pages.length || !(maxPages >= 1) || !Number.isFinite(budgetBytes) || budgetBytes < pages[0]!.count * STREAM_SPLAT_BYTES || (visible && !visible(pages[0]!))) return [];
  const score = (p: SplatStreamPage): number => {
    const dx = (p.min[0] + p.max[0]) / 2 - (camera[0] ?? 0), dy = (p.min[1] + p.max[1]) / 2 - (camera[1] ?? 0), dz = (p.min[2] + p.max[2]) / 2 - (camera[2] ?? 0);
    return Math.hypot(p.max[0]-p.min[0], p.max[1]-p.min[1], p.max[2]-p.min[2]) * .5 / Math.max(1e-6, Math.hypot(dx,dy,dz)) * pixelsPerRadian;
  };
  type Candidate = { id: number; score: number };
  const heap: Candidate[] = [];
  const better = (a: Candidate, b: Candidate): boolean => a.score > b.score || (a.score === b.score && a.id < b.id);
  const push = (v: Candidate): void => { let i=heap.length; heap.push(v); while(i>0){const p=(i-1)>>1;if(!better(v,heap[p]!))break;heap[i]=heap[p]!;i=p;}heap[i]=v; };
  const pop = (): Candidate => { const top=heap[0]!, last=heap.pop()!; if(heap.length){let i=0;while(true){let c=i*2+1;if(c>=heap.length)break;if(c+1<heap.length&&better(heap[c+1]!,heap[c]!))c++;if(!better(heap[c]!,last))break;heap[i]=heap[c]!;i=c;}heap[i]=last;}return top; };
  const out=[0]; let used=pages[0]!.count*STREAM_SPLAT_BYTES;
  for (const id of pages[0]!.children) { const p=pages[id]!; if ((!visible || visible(p))) push({id,score:score(p)}); }
  while(heap.length && out.length < maxPages){const c=pop();if(c.score<minPixelRadius)break;const p=pages[c.id]!;const cost=p.count*STREAM_SPLAT_BYTES;if(used+cost>budgetBytes)continue;used+=cost;out.push(c.id);for(const id of p.children){const child=pages[id]!;if(!visible||visible(child))push({id,score:score(child)});}}
  return out;
}

export function decodeSplatPage(page: SplatStreamPage, bytes: ArrayBuffer): ParsedSplatCloud & { segments: Uint32Array; sh: Float32Array } {
  if (!Number.isSafeInteger(page.count) || page.count < 0 || page.count * 48 !== bytes.byteLength || !f32(page.shScale) || page.shScale < 0) throw new Error('invalid splat page bytes');
  const n=page.count, view=new DataView(bytes), positions=new Float32Array(n*3), scales=new Float32Array(n*3), quats=new Float32Array(n*4), colors=new Float32Array(n*3), opacities=new Float32Array(n), segments=new Uint32Array(n), sh=new Float32Array(n*9);
  let minX=Infinity,minY=Infinity,minZ=Infinity,maxX=-Infinity,maxY=-Infinity,maxZ=-Infinity;
  for(let i=0;i<n;i++){
    const o=i*48,x=view.getFloat32(o,true),y=view.getFloat32(o+4,true),z=view.getFloat32(o+8,true),sx=view.getFloat32(o+12,true),sy=view.getFloat32(o+16,true),sz=view.getFloat32(o+20,true);
    if(![x,y,z,sx,sy,sz].every(f32)||sx<=0||sy<=0||sz<=0)throw new Error('invalid splat record');
    positions[i*3]=x;positions[i*3+1]=y;positions[i*3+2]=z;scales[i*3]=sx;scales[i*3+1]=sy;scales[i*3+2]=sz;
    minX=Math.min(minX,x);minY=Math.min(minY,y);minZ=Math.min(minZ,z);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);maxZ=Math.max(maxZ,z);
    const qx=view.getInt8(o+24)/127,qy=view.getInt8(o+25)/127,qz=view.getInt8(o+26)/127,qw=view.getInt8(o+27)/127,len=Math.hypot(qx,qy,qz,qw);
    if(!Number.isFinite(len)||len===0)throw new Error('invalid splat rotation');
    quats[i*4]=qw/len;quats[i*4+1]=qx/len;quats[i*4+2]=qy/len;quats[i*4+3]=qz/len;
    colors[i*3]=view.getUint8(o+28)/255;colors[i*3+1]=view.getUint8(o+29)/255;colors[i*3+2]=view.getUint8(o+30)/255;opacities[i]=view.getUint8(o+31)/255;segments[i]=view.getUint32(o+32,true);
    for(let j=0;j<9;j++)sh[i*9+j]=view.getInt8(o+36+j)*page.shScale;
  }
  const center:[number,number,number]=n?[(minX+maxX)/2,(minY+maxY)/2,(minZ+maxZ)/2]:[0,0,0];let radius=0;
  for(let i=0;i<n;i++)radius=Math.max(radius,Math.hypot(positions[i*3]!-center[0],positions[i*3+1]!-center[1],positions[i*3+2]!-center[2]));
  return {count:n,positions,scales,quats,colors,opacities,shRest:sh,shBands:1,center,radius,segments,sh};
}
