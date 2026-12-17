import type { ParsedSplatCloud } from './splat-ply.ts';

export type ParsedGaussianSplatScene = ParsedSplatCloud;
export interface GaussianTetCage {
  scene: ParsedGaussianSplatScene;
  vertices: Float32Array;
  indices: Uint32Array;
  invDm: Float32Array;
  bary: Float32Array;
  tetIndices: Uint32Array;
  restScales: Float32Array;
  restRotations: Float32Array;
  restPositions: Float32Array;
  count: number;
}

const det3 = (a: number[], b: number[], c: number[]) => a[0]*(b[1]*c[2]-b[2]*c[1])-b[0]*(a[1]*c[2]-a[2]*c[1])+c[0]*(a[1]*b[2]-a[2]*b[1]);
const idx = (x: number, y: number, z: number, n: number) => (z*n+y)*n+x;
function inverseColumns(a: number[], b: number[], c: number[]): number[] {
  const d=det3(a,b,c); if (Math.abs(d)<1e-15) throw new Error('Degenerate tetrahedron');
  // Row-major inverse of a matrix whose columns are a,b,c.
  return [(b[1]*c[2]-b[2]*c[1])/d,(c[0]*b[2]-b[0]*c[2])/d,(b[0]*c[1]-b[1]*c[0])/d,
    (c[1]*a[2]-a[1]*c[2])/d,(a[0]*c[2]-c[0]*a[2])/d,(c[0]*a[1]-a[0]*c[1])/d,
    (a[1]*b[2]-b[1]*a[2])/d,(b[0]*a[2]-a[0]*b[2])/d,(a[0]*b[1]-b[0]*a[1])/d];
}
function multiply(a: number[], b: number[]): number[] { const r=new Array(9).fill(0); for(let i=0;i<3;i++)for(let j=0;j<3;j++)for(let k=0;k<3;k++)r[i*3+j]+=a[i*3+k]*b[k*3+j]; return r; }
function transpose(a: number[]): number[] { return [a[0],a[3],a[6],a[1],a[4],a[7],a[2],a[5],a[8]]; }

export function buildGaussianTetCage(scene: ParsedGaussianSplatScene, gridRes = 4, margin = 0.05): GaussianTetCage {
  const n=Math.max(2,Math.floor(gridRes)), p=scene.positions;
  let lo=[Infinity,Infinity,Infinity], hi=[-Infinity,-Infinity,-Infinity];
  for(let i=0;i<p.length;i+=3)for(let k=0;k<3;k++){lo[k]=Math.min(lo[k],p[i+k]);hi[k]=Math.max(hi[k],p[i+k]);}
  if(!p.length) lo=[-0.5,-0.5,-0.5],hi=[0.5,0.5,0.5];
  for(let k=0;k<3;k++){let span=hi[k]-lo[k]; if(span<1e-5)span=1; lo[k]-=span*margin;hi[k]+=span*margin;}
  const vertices=new Float32Array((n+1)**3*3);
  for(let z=0;z<=n;z++)for(let y=0;y<=n;y++)for(let x=0;x<=n;x++){const at=idx(x,y,z,n+1)*3;vertices.set([lo[0]+(hi[0]-lo[0])*x/n,lo[1]+(hi[1]-lo[1])*y/n,lo[2]+(hi[2]-lo[2])*z/n],at);}
  const pattern=[[0,1,2,4],[3,1,2,7],[5,1,4,7],[6,2,4,7],[1,2,4,7]];
  const tets:number[][]=[];
  for(let z=0;z<n;z++)for(let y=0;y<n;y++)for(let x=0;x<n;x++){
    const corner=(b:number)=>idx(x+(b&1),y+((b>>1)&1),z+((b>>2)&1),n+1);
    for(const base of pattern){const bits=(x+y+z)&1?base.map(b=>b^7):base; tets.push(bits.map(corner));}
  }
  const tetBounds=new Float32Array(tets.length*6);
  for(let t=0;t<tets.length;t++){
    const ids=tets[t]!;
    for(let k=0;k<3;k++){
      const a=vertices[ids[0]!*3+k]!,b=vertices[ids[1]!*3+k]!,c=vertices[ids[2]!*3+k]!,d=vertices[ids[3]!*3+k]!;
      tetBounds[t*6+k]=Math.min(a,b,c,d); tetBounds[t*6+3+k]=Math.max(a,b,c,d);
    }
  }
  const inv=new Float32Array(tets.length*12);
  for(let t=0;t<tets.length;t++){
    const ids=tets[t], point=(id:number)=>Array.from(vertices.slice(id*3,id*3+3));
    const x0=point(ids[0]); let e1=point(ids[1]).map((v,k)=>v-x0[k]),e2=point(ids[2]).map((v,k)=>v-x0[k]); const e3=point(ids[3]).map((v,k)=>v-x0[k]);
    if(det3(e1,e2,e3)<0){[ids[1],ids[2]]=[ids[2],ids[1]]; const q=point(ids[1]); const r=point(ids[2]); e1=q.map((v,k)=>v-x0[k]); e2=r.map((v,k)=>v-x0[k]);}
    const mat=inverseColumns(e1,e2,e3); inv.set(mat,t*12);
  }
  const bary=new Float32Array(scene.count*4), tetIndices=new Uint32Array(scene.count), identityTet=tets[0];
  const cellSize=[(hi[0]-lo[0])/n,(hi[1]-lo[1])/n,(hi[2]-lo[2])/n], aabbPad=Math.max(...cellSize)*1e-5;
  for(let s=0;s<scene.count;s++){
    const px=p[s*3],py=p[s*3+1],pz=p[s*3+2];
    const ix=Math.floor((px-lo[0])/cellSize[0]),iy=Math.floor((py-lo[1])/cellSize[1]),iz=Math.floor((pz-lo[2])/cellSize[2]);
    const inGrid=ix>=0&&ix<n&&iy>=0&&iy<n&&iz>=0&&iz<n;
    const axisCells=(q:number,cell:number)=>{const cells=[cell],nearest=Math.round(q);if(Math.abs(q-nearest)<1.1e-5&&nearest>0)cells.push(nearest-1);return cells.filter(v=>v>=0&&v<n);};
    const cellStarts=inGrid?axisCells((px-lo[0])/cellSize[0],ix).flatMap(x=>axisCells((py-lo[1])/cellSize[1],iy).flatMap(y=>axisCells((pz-lo[2])/cellSize[2],iz).map(z=>((z*n+y)*n+x)*5))).sort((a,b)=>a-b):[0];
    let found=false;
    for(const cellStart of cellStarts)for(let t=cellStart;t<cellStart+(inGrid?5:tets.length)&&!found;t++){
      const bounds=t*6;
      if(px<tetBounds[bounds]!-aabbPad||py<tetBounds[bounds+1]!-aabbPad||pz<tetBounds[bounds+2]!-aabbPad||px>tetBounds[bounds+3]!+aabbPad||py>tetBounds[bounds+4]!+aabbPad||pz>tetBounds[bounds+5]!+aabbPad)continue;
      const ids=tets[t], v0=ids[0]*3, dx=px-vertices[v0],dy=py-vertices[v0+1],dz=pz-vertices[v0+2],m=t*12;
      const u=inv[m]*dx+inv[m+1]*dy+inv[m+2]*dz,v=inv[m+3]*dx+inv[m+4]*dy+inv[m+5]*dz,w=inv[m+6]*dx+inv[m+7]*dy+inv[m+8]*dz;
      if(u>=-1e-5&&v>=-1e-5&&w>=-1e-5&&u+v+w<=1.00001){bary[s*4]=1-u-v-w;bary[s*4+1]=u;bary[s*4+2]=v;bary[s*4+3]=w;tetIndices[s]=t;found=true;}
    }
    if(!found&&!inGrid){const ids=identityTet,v0=ids[0]*3,dx=px-vertices[v0],dy=py-vertices[v0+1],dz=pz-vertices[v0+2],m=0;const u=inv[m]*dx+inv[m+1]*dy+inv[m+2]*dz,v=inv[m+3]*dx+inv[m+4]*dy+inv[m+5]*dz,w=inv[m+6]*dx+inv[m+7]*dy+inv[m+8]*dz;bary.set([1-u-v-w,u,v,w],s*4);}
  }
  return {scene,vertices,indices:Uint32Array.from(tets.flat()),invDm:inv,bary,tetIndices,restScales:scene.scales.slice(),restRotations:scene.quats.slice(),restPositions:scene.positions.slice(),count:scene.count};
}

export function buildSharedTetCageMeshData(scene: ParsedGaussianSplatScene, gridRes = 4, margin = 0.05): { cage: GaussianTetCage; meshData: { positions: Float32Array; tetV: Uint32Array; tetDmInv: Float32Array; vertexCount: number; tetCount: number } } {
  const cage = buildGaussianTetCage(scene, gridRes, margin);
  const tetDmInv = new Float32Array(cage.indices.length / 4 * 9);
  for (let t=0; t<cage.indices.length/4; t++) tetDmInv.set(cage.invDm.subarray(t*12,t*12+9),t*9);
  return { cage, meshData: { positions: cage.vertices, tetV: cage.indices, tetDmInv, vertexCount: cage.vertices.length/3, tetCount: cage.indices.length/4 } };
}

export function pickTetCageRay(cage: GaussianTetCage, livePositionsXYZ: Float32Array, rayOrigin: ArrayLike<number>, rayDir: ArrayLike<number>): { hit: boolean; t: number; tetIndex: number; hitPoint: [number,number,number]; nearestVertices: [number,number,number,number] } {
  const cross=(a:ArrayLike<number>,b:ArrayLike<number>)=>[a[1]!*b[2]!-a[2]!*b[1]!,a[2]!*b[0]!-a[0]!*b[2]!,a[0]!*b[1]!-a[1]!*b[0]!];
  const sub=(a:ArrayLike<number>,b:ArrayLike<number>)=>[a[0]!-b[0]!,a[1]!-b[1]!,a[2]!-b[2]!];
  const dot=(a:ArrayLike<number>,b:ArrayLike<number>)=>a[0]!*b[0]!+a[1]!*b[1]!+a[2]!*b[2]!;
  let best=Infinity, bestTet=-1, point:[number,number,number]=[0,0,0], nearest:[number,number,number,number]=[0,0,0,0];
  for(let t=0;t<cage.indices.length/4;t++){
    const ids=Array.from(cage.indices.subarray(t*4,t*4+4));
    const p=ids.map(id=>Array.from(livePositionsXYZ.subarray(id*3,id*3+3)));
    for(const face of [[0,1,2],[0,1,3],[0,2,3],[1,2,3]]){
      const a=p[face[0]!]!, e1=sub(p[face[1]!]!,a), e2=sub(p[face[2]!]!,a), h=cross(rayDir,e2), det=dot(e1,h);
      if(Math.abs(det)<1e-10)continue;
      const inv=1/det, s=sub(rayOrigin,a), u=inv*dot(s,h); if(u<0||u>1)continue;
      const q=cross(s,e1), v=inv*dot(rayDir,q); if(v<0||u+v>1)continue;
      const hitT=inv*dot(e2,q); if(hitT<0||hitT>=best)continue;
      best=hitT;bestTet=t;point=[rayOrigin[0]!+hitT*rayDir[0]!,rayOrigin[1]!+hitT*rayDir[1]!,rayOrigin[2]!+hitT*rayDir[2]!];
      nearest=ids.sort((i,j)=>{const di=(livePositionsXYZ[i*3]!-point[0])**2+(livePositionsXYZ[i*3+1]!-point[1])**2+(livePositionsXYZ[i*3+2]!-point[2])**2;const dj=(livePositionsXYZ[j*3]!-point[0])**2+(livePositionsXYZ[j*3+1]!-point[1])**2+(livePositionsXYZ[j*3+2]!-point[2])**2;return di-dj;}) as [number,number,number,number];
    }
  }
  return {hit:bestTet>=0,t:best,tetIndex:bestTet,hitPoint:point,nearestVertices:nearest};
}

function jacobiEigen(a0:number[]):{values:number[];vectors:number[]} {
  const a=a0.slice(),u=[1,0,0,0,1,0,0,0,1];
  for(let s=0;s<5;s++)for(const [p,q] of [[0,1],[0,2],[1,2]]){
    const pq=a[p*3+q]; if(Math.abs(pq)<1e-14)continue;
    const tau=(a[q*3+q]-a[p*3+p])/(2*pq),t=(tau<0?-1:1)/(Math.abs(tau)+Math.sqrt(1+tau*tau)),c=1/Math.sqrt(1+t*t),sn=t*c;
    const j=[1,0,0,0,1,0,0,0,1]; j[p*3+p]=c;j[q*3+q]=c;j[p*3+q]=sn;j[q*3+p]=-sn;
    const next=multiply(transpose(j),multiply(a,j)), nu=multiply(u,j); for(let k=0;k<9;k++){a[k]=next[k];u[k]=nu[k];}
  }
  const order=[0,1,2].sort((x,y)=>a[y*3+y]-a[x*3+x]);
  let vectors=[]; for(let row=0;row<3;row++)for(let col=0;col<3;col++)vectors.push(u[row*3+order[col]]);
  if(det3([vectors[0],vectors[3],vectors[6]],[vectors[1],vectors[4],vectors[7]],[vectors[2],vectors[5],vectors[8]])<0){vectors[2]*=-1;vectors[5]*=-1;vectors[8]*=-1;}
  return {values:order.map(k=>a[k*3+k]),vectors};
}
function quaternion(m:number[]):number[]{
  const tr=m[0]+m[4]+m[8]; let q:number[];
  if(tr>0){const s=Math.sqrt(tr+1)*2;q=[.25*s,(m[7]-m[5])/s,(m[2]-m[6])/s,(m[3]-m[1])/s];}
  else if(m[0]>m[4]&&m[0]>m[8]){const s=Math.sqrt(1+m[0]-m[4]-m[8])*2;q=[(m[7]-m[5])/s,.25*s,(m[1]+m[3])/s,(m[2]+m[6])/s];}
  else if(m[4]>m[8]){const s=Math.sqrt(1+m[4]-m[0]-m[8])*2;q=[(m[2]-m[6])/s,(m[1]+m[3])/s,.25*s,(m[5]+m[7])/s];}
  else {const s=Math.sqrt(1+m[8]-m[0]-m[4])*2;q=[(m[3]-m[1])/s,(m[2]+m[6])/s,(m[5]+m[7])/s,.25*s];}
  const l=Math.hypot(...q)||1; return q.map(v=>v/l);
}
export function deformGaussiansByTetCageCPU(cage:GaussianTetCage,deformedPositions:Float32Array):{positions:Float32Array;rotations:Float32Array;scales:Float32Array}{
  const positions=new Float32Array(cage.count*3),rotations=new Float32Array(cage.count*4),scales=new Float32Array(cage.count*3);
  const feByTet=new Map<number,number[]>();
  for(let i=0;i<cage.count;i++){
    const t=cage.tetIndices[i]!, base=t*4, a=cage.indices[base]!*3,b=cage.indices[base+1]!*3,c=cage.indices[base+2]!*3,d=cage.indices[base+3]!*3;
    const bary=i*4, w0=cage.bary[bary]!,w1=cage.bary[bary+1]!,w2=cage.bary[bary+2]!,w3=cage.bary[bary+3]!,out=i*3;
    for(let k=0;k<3;k++)positions[out+k]=w0*deformedPositions[a+k]!+w1*deformedPositions[b+k]!+w2*deformedPositions[c+k]!+w3*deformedPositions[d+k]!;
    let fe=feByTet.get(t);
    if(!fe){
      const ds=[deformedPositions[b]!-deformedPositions[a]!,deformedPositions[c]!-deformedPositions[a]!,deformedPositions[d]!-deformedPositions[a]!,deformedPositions[b+1]!-deformedPositions[a+1]!,deformedPositions[c+1]!-deformedPositions[a+1]!,deformedPositions[d+1]!-deformedPositions[a+1]!,deformedPositions[b+2]!-deformedPositions[a+2]!,deformedPositions[c+2]!-deformedPositions[a+2]!,deformedPositions[d+2]!-deformedPositions[a+2]!];
      const inv=cage.invDm, m=t*12; const im=[inv[m]!,inv[m+1]!,inv[m+2]!,inv[m+3]!,inv[m+4]!,inv[m+5]!,inv[m+6]!,inv[m+7]!,inv[m+8]!];
      fe=multiply(ds,im);const determinant=det3([fe[0]!,fe[3]!,fe[6]!],[fe[1]!,fe[4]!,fe[7]!],[fe[2]!,fe[5]!,fe[8]!]);
      if(!(determinant>=1e-6)||!Number.isFinite(determinant))fe=[1,0,0,0,1,0,0,0,1];
      feByTet.set(t,fe);
    }
    const q=i*4,qw=cage.restRotations[q]!,qx=cage.restRotations[q+1]!,qy=cage.restRotations[q+2]!,qz=cage.restRotations[q+3]!;
    const r=[1-2*(qy*qy+qz*qz),2*(qx*qy-qw*qz),2*(qx*qz+qw*qy),2*(qx*qy+qw*qz),1-2*(qx*qx+qz*qz),2*(qy*qz-qw*qx),2*(qx*qz-qw*qy),2*(qy*qz+qw*qx),1-2*(qx*qx+qy*qy)];
    const sx=cage.restScales[out]!,sy=cage.restScales[out+1]!,sz=cage.restScales[out+2]!;
    const m=multiply(multiply(fe,r),[sx,0,0,0,sy,0,0,0,sz]),sigma=multiply(m,transpose(m)),eig=jacobiEigen(sigma),rot=quaternion(eig.vectors);
    const restSorted=[sx,sy,sz].sort((a,b)=>b-a);
    rotations.set(rot,q);for(let k=0;k<3;k++)scales[out+k]=Math.max(.1*restSorted[k]!,Math.min(4*restSorted[k]!,Math.sqrt(Math.max(eig.values[k]!,0))));
  }
  return {positions,rotations,scales};
}

export function deformGaussiansByTetCageRenderCPU(cage:GaussianTetCage,deformedPositions:Float32Array):Float32Array {
  const reference=deformGaussiansByTetCageCPU(cage,deformedPositions), out=new Float32Array(cage.count*16);
  for(let i=0;i<cage.count;i++){
    const at=i*16, p=i*3, q=i*4;
    out.set([reference.positions[p]!,reference.positions[p+1]!,reference.positions[p+2]!,cage.scene.opacities[i]??1],at);
    out.set([reference.scales[p]!,reference.scales[p+1]!,reference.scales[p+2]!,0],at+4);
    out.set(reference.rotations.subarray(q,q+4),at+8);
    out.set([cage.scene.colors[p]!,cage.scene.colors[p+1]!,cage.scene.colors[p+2]!,1.0],at+12);
  }
  return out;
}

export class ElasticTetCageSolver {
  readonly cage: GaussianTetCage;
  readonly positions: Float32Array;
  readonly velocities: Float32Array;
  readonly rest: Float32Array;
  readonly edges: Uint32Array;
  youngsModulus: number;
  floorY: number;
  private active = false;
  constructor(cage: GaussianTetCage, options: { youngsModulus?: number; floorY?: number } = {}) {
    this.cage=cage; this.positions=cage.vertices.slice(); this.rest=cage.vertices.slice(); this.velocities=new Float32Array(cage.vertices.length);
    this.youngsModulus=options.youngsModulus??1000; this.floorY=options.floorY??-Infinity;
    const seen=new Set<string>(), edges:number[]=[];
    for(let t=0;t<cage.indices.length;t+=4) for(let a=0;a<4;a++) for(let b=a+1;b<4;b++) { const i=cage.indices[t+a]!,j=cage.indices[t+b]!,key=i<j?`${i}:${j}`:`${j}:${i}`; if(!seen.has(key)){seen.add(key);edges.push(i,j);} }
    this.edges=Uint32Array.from(edges);
  }
  isAnimating(): boolean { return this.active; }
  impulse(point:ArrayLike<number>, impulse:ArrayLike<number>, radius=0.5): void {
    const r2=Math.max(radius*radius,1e-8);
    for(let i=0;i<this.positions.length/3;i++){const at=i*3,dx=this.positions[at]!-point[0]!,dy=this.positions[at+1]!-point[1]!,dz=this.positions[at+2]!-point[2]!,w=Math.exp(-0.5*(dx*dx+dy*dy+dz*dz)/r2);for(let k=0;k<3;k++)this.velocities[at+k]+=impulse[k]!*w;}
    this.active=true;
  }
  bounce(): void { const center=[0,0,0]; for(let i=0;i<this.positions.length;i+=3)for(let k=0;k<3;k++)center[k]+=this.positions[i+k]!/(this.positions.length/3); this.impulse(center,[0,4,0],Math.max(.2,this.cage.scene.radius)); }
  reset(): void { this.positions.set(this.rest); this.velocities.fill(0); this.active=false; }
  step(dt=1/60): boolean {
    const h=Math.min(1/30,Math.max(1/240,dt)), stiffness=Math.min(1.5,Math.max(.02,this.youngsModulus/10000));
    const force=new Float32Array(this.positions.length);
    for(let e=0;e<this.edges.length;e+=2){const a=this.edges[e]!*3,b=this.edges[e+1]!*3,dx=this.positions[b]!-this.positions[a]!,dy=this.positions[b+1]!-this.positions[a+1]!,dz=this.positions[b+2]!-this.positions[a+2]!,len=Math.hypot(dx,dy,dz)||1,rx=this.rest[b]!-this.rest[a]!,ry=this.rest[b+1]!-this.rest[a+1]!,rz=this.rest[b+2]!-this.rest[a+2]!,restLen=Math.hypot(rx,ry,rz),f=(len-restLen)*stiffness*8/len;for(const [k,d] of [[0,dx],[1,dy],[2,dz]] as const){force[a+k]+=f*d;force[b+k]-=f*d;}}
    let energy=0;
    for(let i=0;i<this.positions.length;i+=3){for(let k=0;k<3;k++){const gravity=k===1?-9.8*h:0;this.velocities[i+k]=(this.velocities[i+k]!+force[i+k]!*h+gravity)*.96;this.positions[i+k]+=this.velocities[i+k]!*h;energy+=this.velocities[i+k]!**2;} if(this.positions[i+1]!<this.floorY){this.positions[i+1]=this.floorY;if(this.velocities[i+1]!<0)this.velocities[i+1]*=-.45;}}
    if(energy<1e-5){this.velocities.fill(0);this.active=false;} return this.active;
  }
}

export class SplatDeformWebGPUPass {
  readonly tetBuffer:any; readonly restBuffer:any; readonly restVerts:any; readonly paramsBuffer:any; readonly pipeline:any; readonly bindGroupLayout:any; readonly count:number;
  readonly outputBuffer:any;
  private readonly device:any;
  private cachedLive:any=null; private cachedOutput:any=null; private cachedGroup:any=null;
  readonly cage:GaussianTetCage;
  constructor(device:any,cage:GaussianTetCage,persistent=true){
    this.device=device; this.cage=cage;
    this.count=cage.count; const usage=(globalThis as any).GPUBufferUsage??{STORAGE:128,COPY_DST:8,UNIFORM:64,VERTEX:32};
    this.outputBuffer=persistent?device.createBuffer({size:Math.max(64,this.count*64),usage:usage.STORAGE|usage.VERTEX}):null;
    const tetData=new ArrayBuffer(cage.indices.length*64/4),view=new DataView(tetData);
    for(let i=0;i<cage.indices.length/4;i++){const at=i*64; for(let k=0;k<4;k++)view.setUint32(at+k*4,cage.indices[i*4+k],true); for(let k=0;k<3;k++)view.setFloat32(at+16+k*4,cage.invDm[i*12+k*3],true); for(let k=0;k<3;k++)view.setFloat32(at+32+k*4,cage.invDm[i*12+k*3+1],true); for(let k=0;k<3;k++)view.setFloat32(at+48+k*4,cage.invDm[i*12+k*3+2],true);}
    this.restVerts=device.createBuffer({size:Math.max(12,cage.vertices.byteLength),usage:usage.STORAGE|usage.COPY_DST}); if(cage.vertices.byteLength)device.queue.writeBuffer(this.restVerts,0,cage.vertices);
    this.tetBuffer=device.createBuffer({size:Math.max(64,tetData.byteLength),usage:usage.STORAGE|usage.COPY_DST}); if(tetData.byteLength)device.queue.writeBuffer(this.tetBuffer,0,tetData);
    const rest=new ArrayBuffer(Math.max(96,cage.count*96)), rv=new DataView(rest);
    for(let i=0;i<cage.count;i++){const at=i*96; const vectors=[cage.restPositions.subarray(i*3,i*3+3),cage.restScales.subarray(i*3,i*3+3),cage.restRotations.subarray(i*4,i*4+4),cage.bary.subarray(i*4,i*4+4),cage.scene.colors.subarray(i*3,i*3+3)]; for(let v=0;v<5;v++)for(let k=0;k<4;k++)rv.setFloat32(at+v*16+k*4,vectors[v][k]??0,true); rv.setFloat32(at+28,cage.scene.opacities[i]??1,true); rv.setFloat32(at+76,1.0,true); rv.setUint32(at+80,cage.tetIndices[i],true);}
    this.restBuffer=device.createBuffer({size:rest.byteLength,usage:usage.STORAGE|usage.COPY_DST}); if(cage.count)device.queue.writeBuffer(this.restBuffer,0,rest);
    this.paramsBuffer=device.createBuffer({size:16,usage:usage.UNIFORM|usage.COPY_DST}); device.queue.writeBuffer(this.paramsBuffer,0,new Uint32Array([cage.count,0,0,0]));
    const shader=device.createShaderModule({code:SPLAT_DEFORM_TET_WGSL}); const stage=(globalThis as any).GPUShaderStage??{COMPUTE:4};
    this.bindGroupLayout=device.createBindGroupLayout({entries:[0,1,2,3,4].map(binding=>({binding,visibility:stage.COMPUTE,buffer:{type:binding===4?'uniform':binding===3?'storage':'read-only-storage'}}))});
    this.pipeline=device.createComputePipeline({layout:device.createPipelineLayout({bindGroupLayouts:[this.bindGroupLayout]}),compute:{module:shader,entryPoint:'main'}});
  }
  dispatch(encoder:any,liveTetPositions:any,outputBuffer?:any):any{
    const usage=(globalThis as any).GPUBufferUsage??{STORAGE:128};
    const output=outputBuffer??this.outputBuffer??this.device.createBuffer({size:Math.max(64,this.count*64),usage:usage.STORAGE|((globalThis as any).GPUBufferUsage?.VERTEX??32)});
    let group=this.cachedGroup;
    if(!group||this.cachedLive!==liveTetPositions||this.cachedOutput!==output){
      group=this.device.createBindGroup({layout:this.bindGroupLayout,entries:[{binding:0,resource:{buffer:liveTetPositions}},{binding:1,resource:{buffer:this.tetBuffer}},{binding:2,resource:{buffer:this.restBuffer}},{binding:3,resource:{buffer:output}},{binding:4,resource:{buffer:this.paramsBuffer}}]});
      this.cachedLive=liveTetPositions;this.cachedOutput=output;this.cachedGroup=group;
    }
    const pass=encoder.beginComputePass();pass.setPipeline(this.pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(Math.ceil(this.count/64));pass.end();return output;
  }
  dispose(){this.tetBuffer.destroy?.();this.restBuffer.destroy?.();this.restVerts.destroy?.();this.paramsBuffer.destroy?.();this.outputBuffer?.destroy?.();}
}
import { SPLAT_DEFORM_TET_WGSL } from './splat-deform-wgsl.ts';
export { SPLAT_DEFORM_TET_WGSL };
