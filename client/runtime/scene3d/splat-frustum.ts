import type { SplatStreamPage } from './splat-stream.ts';

/** Build conservative page visibility and camera metrics for a transformed splat stream. */
export function splatStreamView(
  model: ArrayLike<number>, upAxis: 'y' | '-y' | 'z' | '-z', view: ArrayLike<number>, viewProj: ArrayLike<number>, focalY: number,
): { eye: [number, number, number]; pixelsPerRadian: number; visible: (page: SplatStreamPage) => boolean } {
  let valid = true;
  for (let i = 0; i < 16; i++) if (!Number.isFinite(model[i]) || !Number.isFinite(view[i]) || !Number.isFinite(viewProj[i])) valid = false;
  const axis = upAxis === '-y' ? [1,0,0,0, 0,-1,0,0, 0,0,-1,0, 0,0,0,1]
    : upAxis === 'z' ? [1,0,0,0, 0,0,-1,0, 0,1,0,0, 0,0,0,1]
    : upAxis === '-z' ? [1,0,0,0, 0,0,1,0, 0,-1,0,0, 0,0,0,1]
    : [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
  const multiply = (a: ArrayLike<number>, b: ArrayLike<number>): number[] => {
    const out = new Array<number>(16).fill(0);
    for (let c=0;c<4;c++) for(let r=0;r<4;r++) for(let k=0;k<4;k++) out[c*4+r]! += a[k*4+r]! * b[c*4+k]!;
    return out;
  };
  const localToWorld = multiply(model, axis);
  const clip = multiply(viewProj, localToWorld);
  const rows = [
    [clip[3]!+clip[0]!,clip[7]!+clip[4]!,clip[11]!+clip[8]!,clip[15]!+clip[12]!],
    [clip[3]!-clip[0]!,clip[7]!-clip[4]!,clip[11]!-clip[8]!,clip[15]!-clip[12]!],
    [clip[3]!+clip[1]!,clip[7]!+clip[5]!,clip[11]!+clip[9]!,clip[15]!+clip[13]!],
    [clip[3]!-clip[1]!,clip[7]!-clip[5]!,clip[11]!-clip[9]!,clip[15]!-clip[13]!],
    [clip[3]!+clip[2]!,clip[7]!+clip[6]!,clip[11]!+clip[10]!,clip[15]!+clip[14]!],
    [clip[3]!-clip[2]!,clip[7]!-clip[6]!,clip[11]!-clip[10]!,clip[15]!-clip[14]!],
  ];
  for (const p of rows) {
    const n=Math.hypot(p[0]!,p[1]!,p[2]!);
    if (!Number.isFinite(n) || n < 1e-12 || !p.every(Number.isFinite)) { valid=false; continue; }
    p[0]!/=n; p[1]!/=n; p[2]!/=n; p[3]!/=n;
  }
  // Invert the affine node+axis transform for the camera position.
  const a=localToWorld[0]!,b=localToWorld[4]!,c=localToWorld[8]!,d=localToWorld[1]!,e=localToWorld[5]!,f=localToWorld[9]!,g=localToWorld[2]!,h=localToWorld[6]!,i=localToWorld[10]!;
  const det=a*(e*i-f*h)-b*(d*i-f*g)+c*(d*h-e*g);
  let eye:[number,number,number]=[0,0,0];
  if (!Number.isFinite(det) || Math.abs(det)<1e-12) valid=false;
  else {
    const vx=-(view[12]??0),vy=-(view[13]??0),vz=-(view[14]??0);
    // A rigid view's inverse rotation maps its translation to world space.
    const wx=view[0]!*vx+view[1]!*vy+view[2]!*vz, wy=view[4]!*vx+view[5]!*vy+view[6]!*vz, wz=view[8]!*vx+view[9]!*vy+view[10]!*vz;
    const x=wx-localToWorld[12]!,y=wy-localToWorld[13]!,z=wz-localToWorld[14]!;
    eye=[((e*i-f*h)*x+(c*h-b*i)*y+(b*f-c*e)*z)/det,((f*g-d*i)*x+(a*i-c*g)*y+(c*d-a*f)*z)/det,((d*h-e*g)*x+(b*g-a*h)*y+(a*e-b*d)*z)/det];
    if (!eye.every(Number.isFinite)) valid=false;
  }
  // Both radius and distance are in local units. Uniform scaling is
  // already reflected by the inverted camera position.
  const sx = Math.hypot(a,d,g), sy = Math.hypot(b,e,h), sz = Math.hypot(c,f,i);
  const ratio = Math.max(sx,sy,sz) / Math.min(sx,sy,sz);
  const pixelsPerRadian = valid && Number.isFinite(focalY*ratio) ? Math.abs(focalY) * ratio : Number.MAX_VALUE;
  return { eye, pixelsPerRadian, visible(page:SplatStreamPage):boolean {
    if(!valid) return true;
    for(const p of rows) {
      const x=p[0]!>=0?page.max[0]:page.min[0], y=p[1]!>=0?page.max[1]:page.min[1], z=p[2]!>=0?page.max[2]:page.min[2];
      if(!Number.isFinite(x)||!Number.isFinite(y)||!Number.isFinite(z)) return true;
      if(p[0]!*x+p[1]!*y+p[2]!*z+p[3]!<0) return false;
    }
    return true;
  } };
}
