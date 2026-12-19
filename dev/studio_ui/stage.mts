const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function fitCamera(bounds, aspect = 1) {
  const min = bounds?.min ?? [-1, -1, -1];
  const max = bounds?.max ?? [1, 1, 1];
  const center = min.map((value, axis) => (value + max[axis]) * 0.5);
  const radius = Math.max(0.0001, ...min.map((value, axis) => (max[axis] - value) * 0.5));
  return { center, radius, distance: radius / Math.tan(Math.PI / 8) * 1.12, aspect: Math.max(0.01, aspect) };
}

export function createKnotGeometry(longitudinal = 220, radial = 36) {
  const positions = new Float32Array((longitudinal + 1) * (radial + 1) * 3);
  const indices = new Uint32Array(longitudinal * radial * 6);
  const normals = new Float32Array(positions.length);
  const major = .94, minor = .455, tube = .315;
  // A (2, 3) torus knot. The torus normal supplies a continuous frame
  // orthogonal to the curve, including where its projection turns back.
  for (let i = 0; i <= longitudinal; i++) {
    const u = (i % longitudinal) * Math.PI * 2 / longitudinal;
    const x = Math.cos(2*u), y = Math.sin(2*u), z = Math.sin(3*u), r = Math.cos(3*u);
    const a = major + minor * r;
    const center = [x*a, y*a, minor*z];
    const tangent = [-2*y*a - 3*x*minor*z, 2*x*a - 3*y*minor*z, 3*minor*r];
    const length = Math.hypot(...tangent);
    const [tx,ty,tz] = tangent.map(v => v / length);
    const normal = [x*r,y*r,z];
    const binormal = [ty*z-tz*y*r,tz*x*r-tx*z,tx*y*r-ty*x*r];
    for (let j = 0; j <= radial; j++) {
      const v = (j % radial) * Math.PI * 2 / radial;
      const c = Math.cos(v), s = Math.sin(v);
      const index = (i * (radial + 1) + j) * 3;
      for (let k = 0; k < 3; k++) {
        const n = normal[k]*c + binormal[k]*s;
        normals[index+k] = n;
        positions[index+k] = center[k] + tube * n;
      }
    }
  }
  let cursor = 0;
  for (let i = 0; i < longitudinal; i++) for (let j = 0; j < radial; j++) {
    const a = i * (radial + 1) + j, b = a + radial + 1;
    indices.set([a, a + 1, b, a + 1, b + 1, b], cursor);
    cursor += 6;
  }
  return { positions, normals, indices, mode: 'triangles',
    bounds: { min: [-1.71,-1.71,-.77], max: [1.71,1.71,.77] } };
}

const surfaceVS = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec3 vertexColor;
uniform mat4 model, viewProjection;
out vec3 p, n, tint;
void main() {
  vec4 world = model * vec4(position,1.);
  n = mat3(model) * normal;
  p = world.xyz;
  tint = vertexColor;
  gl_Position = viewProjection * world;
  gl_PointSize = 5.;
}`;
const surfaceFS = `#version 300 es
precision highp float;
in vec3 p, n, tint;
uniform vec3 albedo;
uniform vec3 eye;
uniform float roughness, metalness, lightPower;
uniform bool pointsMode, linesMode, textured;
uniform sampler2D image;
out vec4 frag;
float saturate(float x) { return clamp(x,0.,1.); }
float boxLight(vec3 r, vec3 axis, vec3 vertical, vec2 halfSize, float blur) {
  vec3 u=normalize(cross(axis,vertical));
  vec3 v=normalize(cross(u,axis));
  vec2 local=abs(vec2(dot(r,u),dot(r,v))) / max(.001,dot(axis,r));
  vec2 edge=1.-smoothstep(halfSize-blur,halfSize+blur,local);
  return edge.x*edge.y;
}
vec3 key(vec3 N,vec3 V,vec3 L,vec3 base,vec3 f0,float width) {
  vec3 H = normalize(V + L);
  float nh = saturate(dot(N,H)), nl = saturate(dot(N,L));
  float nv = max(.005,dot(N,V)), lh = saturate(dot(L,H));
  float a2 = width*width;
  float d = nh * nh * (a2 - 1.) + 1.;
  float vis = .5/max(.001,nl*sqrt(nv*nv*(1.-a2)+a2)+nv*sqrt(nl*nl*(1.-a2)+a2));
  vec3 F = f0 + (1. - f0)*pow(1.-lh,5.);
  return nl * ((1.-metalness) * (1.-F) * base + F * vis * a2/(d*d)) * .31831;
}
void main() {
  if (linesMode) { frag=vec4(.99,.73,.46,1.); return; }
  if (pointsMode) {
    vec2 rel=gl_PointCoord-.5;
    if (dot(rel,rel)>.25) discard;
    frag=vec4(tint*albedo*lightPower,1.); return;
  }
  vec3 N = length(n) > .00001 ? normalize(n) : normalize(cross(dFdx(p),dFdy(p)));
  vec3 V = normalize(eye-p);
  if (dot(N,V)<0.) N=-N;
  vec3 R = reflect(-V,N);
  vec3 base=pow(clamp(albedo*tint,0.,1.),vec3(2.2));
  if(textured) {
    vec3 weights=pow(abs(N),vec3(6.));
    weights/=weights.x+weights.y+weights.z;
    vec3 tex=texture(image,p.zy).rgb*weights.x+texture(image,p.xz).rgb*weights.y+texture(image,p.xy).rgb*weights.z;
    base *= pow(tex,vec3(2.2));
  }
  float a=max(.04,roughness*roughness);
  vec3 f0=mix(vec3(.04),base,metalness);
  vec3 sun=normalize(vec3(-.63,1.,.56)), back=normalize(vec3(.82,.6,-.8));
  vec3 color=key(N,V,sun,base,f0,a+.14)*vec3(3.3,3.05,2.6)
    + key(N,V,back,base,f0,a+.22)*vec3(1.4,1.9,2.9);
  float edge=pow(1.-saturate(dot(N,V)),5.);
  vec3 fresnel=f0+(max(vec3(1.-roughness),f0)-f0)*edge;
  vec3 up=vec3(0.,1.,0.);
  vec3 env=mix(vec3(.035,.027,.023),vec3(.7,.75,.86),smoothstep(-.47,.96,R.y));
  env+=boxLight(R,normalize(vec3(-1.4,.5,.7)),up,vec2(.27,1.7),a+.05)*vec3(3.1,2.9,2.6);
  env+=boxLight(R,normalize(vec3(.9,.3,-1.)),up,vec2(.15,2.8),a+.025)*vec3(3.1,4.,5.2);
  env+=boxLight(R,normalize(vec3(.34,1.,.3)),vec3(1.,0.,0.),vec2(.31,1.6),a+.06)*vec3(2.);
  float ao=mix(.57,1.,smoothstep(-1.,.15,dot(N,normalize(p+vec3(.0001)))));
  color+=ao*((.22+.16*N.y)*(1.-metalness)*base+env*fresnel*(1.-.48*roughness));
  color*=lightPower;
  color=(color*(2.51*color+.03))/(color*(2.43*color+.59)+.14);
  frag=vec4(pow(max(color,vec3(0.)),vec3(1./2.2)),1.);
}`;
const floorVS=`#version 300 es
out vec2 uv;
void main(){
  uv=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  gl_Position=vec4(uv*2.-1.,0.,1.);
}`;
const floorFS=`#version 300 es
precision highp float;
in vec2 uv;
uniform float aspect;
uniform bool showGrid;
out vec4 frag;
void main(){
  vec2 q=vec2((uv.x-.5)*aspect,uv.y-.55);
  float falloff=exp(-dot(q,q)*2.4);
  vec3 bg=mix(vec3(.115,.125,.14),vec3(.279,.292,.312),falloff);
  bg+=vec3(.028,.024,.02)*uv.y;
  vec2 world=vec2(q.x,.7)/max(.01,.52-uv.y)*4.;
  vec2 line=abs(fract(world-.5)-.5)/max(fwidth(world),vec2(.0001));
  float fade=1.-smoothstep(.07,.46,uv.y);
  if(showGrid) bg+=.049*(1.-min(min(line.x,line.y),1.))*fade;
  float shade=exp(-dot(pow(abs(vec2(q.x,uv.y-.115)),vec2(2.)),vec2(15.,250.)));
  bg*=1.-shade*.67;
  frag=vec4(bg,1.);
}`;
function matrix(fields, camera, aspect, zoom) {
  const rx = fields.rotationX, ry = fields.rotationY, rz = fields.rotationZ;
  const cx=Math.cos(rx),sx=Math.sin(rx),cy=Math.cos(ry),sy=Math.sin(ry),cz=Math.cos(rz),sz=Math.sin(rz);
  const model=[(cy*cz)*fields.scale,(cy*sz)*fields.scale,-sy*fields.scale,0,
    (sx*sy*cz-cx*sz)*fields.scale,(sx*sy*sz+cx*cz)*fields.scale,sx*cy*fields.scale,0,
    (cx*sy*cz+sx*sz)*fields.scale,(cx*sy*sz-sx*cz)*fields.scale,cx*cy*fields.scale,0,0,0,0,1];
  const radius=camera.radius;
  const distance=camera.distance/(zoom*Math.min(1,aspect)), f=1/Math.tan(Math.PI/8), near=radius*.005, far=radius*200;
  // Pivot around imported geometry even if the asset's origin is far from its bounds.
  for (let i=0;i<3;i++) {
    model[12+i]=camera.center[i]+radius*[fields.x,fields.y,fields.z][i]*.5
      -model[i]*camera.center[0]-model[i+4]*camera.center[1]-model[i+8]*camera.center[2];
  }
  const projection=[f/aspect,0,0,0,0,f,0,0,0,0,(far+near)/(near-far),-1,0,0,2*far*near/(near-far),0];
  const view=[1,0,0,0,0,1,0,0,0,0,1,0,-camera.center[0],-camera.center[1],-camera.center[2]-distance,1];
  const multiply=(a,b)=>{const o=new Float32Array(16);for(let c=0;c<4;c++)for(let r=0;r<4;r++)for(let k=0;k<4;k++)o[c*4+r]+=a[k*4+r]*b[c*4+k];return o;};
  return { eye:[camera.center[0],camera.center[1],camera.center[2]+distance], model:new Float32Array(model), vp:multiply(projection,view) };
}


function build(gl, vs, fs) {
  const program=gl.createProgram();
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER,vs],[gl.FRAGMENT_SHADER,fs]]) {
      const shader=gl.createShader(type);
      try {
        gl.shaderSource(shader,source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
        gl.attachShader(program,shader);
      } finally { gl.deleteShader(shader); }
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    return program;
  } catch (error) {gl.deleteProgram(program);throw error;}
}

export function mountStage(canvas, onOrbit = () => {}) {
  const gl=canvas.getContext('webgl2',{antialias:true,alpha:false});
  if (!gl) throw new Error('WebGL2 unavailable');
  const program=build(gl,surfaceVS,surfaceFS), floor=build(gl,floorVS,floorFS);
  const loc={};
  for (const key of ['model','viewProjection','albedo','eye','roughness','metalness','lightPower','pointsMode','linesMode','textured','image'])
    loc[key]=gl.getUniformLocation(program,key);
  const aspectLoc=gl.getUniformLocation(floor,'aspect'), gridLoc=gl.getUniformLocation(floor,'showGrid');
  const vao=gl.createVertexArray();
  const meshBuffers=Array.from({length:3},()=>gl.createBuffer());
  const indexBuffer=gl.createBuffer(), lineBuffer=gl.createBuffer();
  const photo=gl.createTexture();
  const knot=createKnotGeometry();
  let mesh, fields, camera, disposed=false, textured=false, zoom=1;
  let drawCalls=0, triangles=0, points=0, gpuBytes=0, lineCount=0, textureBytes=0;

  function upload(next) {
    mesh=next || knot;
    camera=fitCamera(mesh.bounds);
    gl.bindVertexArray(vao);
    gpuBytes=lineCount=0;
    for (const [i,data] of [mesh.positions,mesh.normals,mesh.colors].entries()) {
      gl.bindBuffer(gl.ARRAY_BUFFER,meshBuffers[i]);
      gl.bufferData(gl.ARRAY_BUFFER,data??0,gl.STATIC_DRAW);
      if (data) {
        gpuBytes+=data.byteLength;
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i,3,gl.FLOAT,false,0,0);
      } else {
        gl.disableVertexAttribArray(i);
        gl.vertexAttrib3f(i,...(i===2?[1,1,1]:[0,0,0]));
      }
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,mesh.indices??0,gl.STATIC_DRAW);
    gpuBytes+=mesh.indices?.byteLength??0;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,lineBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,0,gl.STATIC_DRAW);
    gl.bindVertexArray(null);
  }
  function outline() {
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,lineBuffer);
    if (lineCount) return;
    const indices=mesh.indices;
    const count=indices?indices.length:mesh.positions.length/3;
    const lines=new Uint32Array(Math.floor(count/3)*6);
    for (let i=0;i+2<count;i+=3) {
      const a=indices?indices[i]:i, b=indices?indices[i+1]:i+1, c=indices?indices[i+2]:i+2;
      lines.set([a,b,b,c,c,a],i*2);
    }
    lineCount=lines.length;
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,lines,gl.STATIC_DRAW);
    gpuBytes+=lines.byteLength;
  }
  const defaults={x:0,y:0,z:0,rotationX:.22,rotationY:0,rotationZ:0,scale:1,
    roughness:.28,metalness:.65,color:'#DE763D',light:1,visible:true,wireframe:false,grid:true};
  function draw(next=fields) {
    if (disposed) return;
    fields={...defaults,...next};
    gl.viewport(0,0,canvas.width,canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    // The floor is a screen-space backdrop. Leave the depth buffer clear for the mesh.
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(null);
    gl.useProgram(floor);
    const aspect=canvas.width/Math.max(1,canvas.height);
    gl.uniform1f(aspectLoc,aspect);
    gl.uniform1i(gridLoc,fields.grid?1:0);
    gl.drawArrays(gl.TRIANGLES,0,3);
    drawCalls=1;
    points=triangles=0;
    if (!fields.visible) return;
    gl.enable(gl.DEPTH_TEST);
    gl.useProgram(program);
    const rgb=[1,3,5].map(i=>parseInt(fields.color.slice(i,i+2),16)/255);
    gl.uniform3fv(loc.albedo,rgb);
    gl.uniform1f(loc.roughness,clamp(fields.roughness,0,1));
    gl.uniform1f(loc.metalness,clamp(fields.metalness,0,1));
    gl.uniform1f(loc.lightPower,clamp(fields.light,0,5));
    gl.uniform1i(loc.pointsMode,mesh.mode==='points'?1:0);
    gl.uniform1i(loc.linesMode,fields.wireframe?1:0);
    gl.uniform1i(loc.textured,textured?1:0);
    gl.uniform1i(loc.image,0);
    const m=matrix(fields,camera,aspect,zoom);
    gl.uniform3fv(loc.eye,m.eye);
    gl.uniformMatrix4fv(loc.model,false,m.model);
    gl.uniformMatrix4fv(loc.viewProjection,false,m.vp);
    gl.bindVertexArray(vao);
    if (mesh.mode==='points') {
      points=mesh.positions.length/3;
      gl.drawArrays(gl.POINTS,0,points);
    } else {
      triangles=Math.floor((mesh.indices?.length??mesh.positions.length/3)/3);
      if (fields.wireframe) {
        outline();
        gl.drawElements(gl.LINES,lineCount,gl.UNSIGNED_INT,0);
      } else if (mesh.indices) {
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,indexBuffer);
        gl.drawElements(gl.TRIANGLES,mesh.indices.length,gl.UNSIGNED_INT,0);
      } else gl.drawArrays(gl.TRIANGLES,0,triangles*3);
    }
    gl.bindVertexArray(null);
    drawCalls++;
  }
  function texture(image) {
    gl.bindTexture(gl.TEXTURE_2D,photo);
    const max=gl.getParameter(gl.MAX_TEXTURE_SIZE);
    if (image && (image.width>max||image.height>max)) throw new RangeError('Texture exceeds device dimensions');
    if (image) gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image);
    else gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([255,255,255,255]));
    gl.generateMipmap(gl.TEXTURE_2D);
    textureBytes=0;
    for (let w=image?.width||1,h=image?.height||1;;w=Math.max(1,w>>1),h=Math.max(1,h>>1)) {
      textureBytes+=w*h*4;
      if (w===1&&h===1) break;
    }
    textured=Boolean(image);
    draw();
  }
  upload(knot);
  texture(null);
  const listeners=new AbortController(), opts={signal:listeners.signal};
  let drag=null;
  canvas.addEventListener('pointerdown',e=>{
    if (e.button!==0) return;
    drag={x:e.clientX,y:e.clientY,rx:fields.rotationX,ry:fields.rotationY};
    canvas.setPointerCapture(e.pointerId);
  },opts);
  canvas.addEventListener('pointermove',e=>{
    if (!drag||!canvas.hasPointerCapture(e.pointerId)) return;
    fields.rotationY=drag.ry+(e.clientX-drag.x)*.008;
    fields.rotationX=drag.rx+(e.clientY-drag.y)*.008;
    draw();
    onOrbit(fields.rotationX,fields.rotationY,false);
  },opts);
  canvas.addEventListener('lostpointercapture',()=>{
    if (drag) onOrbit(fields.rotationX,fields.rotationY,true);
    drag=null;
  },opts);
  canvas.addEventListener('wheel',e=>{
    zoom=clamp(zoom*Math.exp(-e.deltaY*.001),.45,2.5);
    draw();e.preventDefault();
  },{...opts,passive:false});
  function dispose() {
    if (disposed) return;
    disposed=true;
    listeners.abort();
    for (const b of [...meshBuffers,indexBuffer,lineBuffer]) gl.deleteBuffer(b);
    gl.deleteTexture(photo);gl.deleteVertexArray(vao);gl.deleteProgram(program);gl.deleteProgram(floor);
  }
  return {
    draw, texture, dispose,
    geometry(next){upload(next);zoom=1;draw();},
    reset(){zoom=1;draw();},
    stats(){return {drawCalls,triangles,points,gpuBytes:gpuBytes+textureBytes,bufferBytes:gpuBytes,textureBytes};}
  };
}
