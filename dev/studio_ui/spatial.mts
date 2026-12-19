const finite = n => typeof n === 'number' && Number.isFinite(n);
const vec = v => Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every(finite) ? v.slice(0, 3) : null;
const idOf = (v, fallback) => v?.id == null ? String(fallback) : String(v.id);

export function inspectSpatial(input, options = {}) {
  const max = options.maxSegments ?? 4096;
  if (!Number.isSafeInteger(max) || max < 0) throw new RangeError('maxSegments must be a non-negative integer');
  const segments = [];
  let truncated = false;
  const add = (kind, id, a, b) => {
    if (!a || !b || !a.every(finite) || !b.every(finite)) return;
    if (segments.length >= max) { truncated = true; return; }
    segments.push({ kind, id: String(id), a, b });
  };
  const colliders = input?.physics?.colliders ?? input?.colliders ?? [];
  const nav = input?.navmesh ?? input?.navMesh;
  const agents = input?.agents ?? [];
  const colliderList = Array.isArray(colliders) ? colliders : [];
  const agentList = Array.isArray(agents) ? agents : [];
  let triangles = 0, colliderCount = 0, agentCount = 0;
  for (let i = 0; i < colliderList.length; i++) {
    if (truncated) break;
    const start = segments.length;
    const c = colliderList[i]; if (!c || typeof c !== 'object') continue;
    const id = idOf(c, i), type = String(c.type ?? c.shape ?? '').toLowerCase();
    let lo = vec(c.min ?? c.bounds?.min), hi = vec(c.max ?? c.bounds?.max);
    const center = vec(c.center ?? c.position);
    const half = vec(c.halfExtents ?? c.half_extents);
    if ((!lo || !hi) && center && half && half.every(x => x >= 0)) { lo = center.map((x,j)=>x-half[j]); hi=center.map((x,j)=>x+half[j]); }
    if ((type === 'aabb' || type === 'box' || lo || hi) && lo && hi) {
      const corners=[]; for(let mask=0;mask<8;mask++) corners.push([0,1,2].map(j=>mask>>j&1?hi[j]:lo[j]));
      for(const [a,b] of [[0,1],[0,2],[0,4],[1,3],[1,5],[2,3],[2,6],[3,7],[4,5],[4,6],[5,7],[6,7]]) add('collider',id,corners[a],corners[b]);
    } else if (type === 'sphere' && center && finite(c.radius) && c.radius >= 0) {
      for(let plane=0;plane<3;plane++) for(let j=0;j<16;j++) { const t=j*Math.PI/8,u=(j+1)*Math.PI/8; const point=q=>{const p=center.slice();p[(plane+1)%3]+=c.radius*Math.cos(q);p[(plane+2)%3]+=c.radius*Math.sin(q);return p;};add('collider',id,point(t),point(u)); }
    } else if (type === 'capsule' && center && finite(c.radius) && c.radius >= 0) {
      const axis=String(c.axis??'y').toLowerCase()==='x'?0:String(c.axis??'y').toLowerCase()==='z'?2:1;
      const halfLen=finite(c.halfLength)?Math.max(0,c.halfLength):finite(c.height)?Math.max(0,c.height/2-c.radius):0;
      const ends=[center.slice(),center.slice()];ends[0][axis]-=halfLen;ends[1][axis]+=halfLen;
      for(const e of ends) for(let j=0;j<16;j++){const t=j*Math.PI/8,u=(j+1)*Math.PI/8;const p=q=>{const x=e.slice();x[(axis+1)%3]+=c.radius*Math.cos(q);x[(axis+2)%3]+=c.radius*Math.sin(q);return x;};add('collider',id,p(t),p(u));}
      add('collider',id,ends[0],ends[1]);
    }
    if (segments.length > start) colliderCount++;
  }
  if (!truncated && nav && typeof nav === 'object') {
    const vertices = nav.vertices; const indices=nav.indices;
    const point = i => !Number.isSafeInteger(i) || i < 0 ? null : Array.isArray(vertices?.[i]) ? vec(vertices[i]) : Array.isArray(vertices) && finite(vertices[i*3]) ? vec(vertices.slice(i*3,i*3+3)) : null;
    const polys=Array.isArray(nav.polygons)?nav.polygons:[];
    const count=polys.length || (Array.isArray(indices) ? Math.floor(indices.length / 3) : 0);
    for (let f=0;f<count && !truncated;f++) {
      const face=polys.length ? polys[f] : indices.slice(f*3,f*3+3);
      if (!Array.isArray(face)||face.length<3) continue;
      if (face.length>max && face.length>4096) {truncated=true;break;}
      const vertices=face.map(point);
      if (!vertices.every(Boolean)) continue;
      triangles+=face.length-2;
      for (let j=0;j<face.length;j++) add('navmesh',idOf(nav,'navmesh'),vertices[j],vertices[(j+1)%face.length]);
    }
  }
  for(let i=0;i<agentList.length && !truncated;i++) { const start=segments.length;const a=agentList[i];if(!a||typeof a!=='object')continue;const p=vec(a.position??a.center);if(!p)continue;const r=a.radius;if(finite(r)&&r>=0)for(let j=0;j<16;j++){const t=j*Math.PI/8,u=(j+1)*Math.PI/8;add('agent',idOf(a,i),[p[0]+r*Math.cos(t),p[1],p[2]+r*Math.sin(t)],[p[0]+r*Math.cos(u),p[1],p[2]+r*Math.sin(u)]);}const v=vec(a.velocity);if(v)add('agent',idOf(a,i),p,p.map((x,j)=>x+v[j])); if (segments.length>start) agentCount++; }
  return { segments, counts: { colliders: colliderCount, triangles, agents: agentCount }, truncated };
}

export function drawSpatial(canvas, input, options = {}) {
  const result = inspectSpatial(input, options), ctx = canvas?.getContext?.('2d');
  if (!ctx) return result;
  const dpr = globalThis.devicePixelRatio || 1, width = canvas.clientWidth || canvas.width, height = canvas.clientHeight || canvas.height;
  canvas.width = Math.max(1, Math.round(width*dpr)); canvas.height = Math.max(1, Math.round(height*dpr)); ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.fillStyle='#20242b';ctx.fillRect(0,0,width,height);
  const pad=24, all=result.segments.flatMap(s=>[s.a,s.b]); let minX=0,maxX=1,minZ=0,maxZ=1;
  if(all.length){minX=Math.min(...all.map(p=>p[0]));maxX=Math.max(...all.map(p=>p[0]));minZ=Math.min(...all.map(p=>p[2]));maxZ=Math.max(...all.map(p=>p[2]));}
  const span=Math.max(maxX-minX,maxZ-minZ,1e-6), scale=Math.max(0,(Math.min(width,height)-pad*2)/span), ox=(width-(maxX-minX)*scale)/2-minX*scale, oy=(height-(maxZ-minZ)*scale)/2+maxZ*scale;
  ctx.strokeStyle='#343a44';ctx.lineWidth=1;const step=Math.max(1e-8, 10**Math.floor(Math.log10(span/4)));
  const xBase=Math.ceil(minX/step)*step, zBase=Math.ceil(minZ/step)*step;
  for(let i=0;i<64 && xBase+i*step<=maxX;i++){const x=xBase+i*step;ctx.beginPath();ctx.moveTo(ox+x*scale,0);ctx.lineTo(ox+x*scale,height);ctx.stroke();}
  for(let i=0;i<64 && zBase+i*step<=maxZ;i++){const z=zBase+i*step;ctx.beginPath();ctx.moveTo(0,oy-z*scale);ctx.lineTo(width,oy-z*scale);ctx.stroke();}
  const colors={collider:'#ee9b55',navmesh:'#65c8a0',agent:'#76a9fa'};
  for(const s of result.segments){ctx.strokeStyle=colors[s.kind];ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(ox+s.a[0]*scale,oy-s.a[2]*scale);ctx.lineTo(ox+s.b[0]*scale,oy-s.b[2]*scale);ctx.stroke();}
  return result;
}
