const SCENE_CLUSTER_SLICES=24,SCENE_CLUSTER_HEADER=8,SCENE_CLUSTER_MAX_REFERENCES=262144,SCENE_CLUSTER_INDEX_BITS=16,SCENE_CLUSTER_LITTLE_ENDIAN=new Uint8Array(new Uint16Array([1]).buffer)[0]===1,SCENE_CLUSTER_VOLUME_FLOATS=7;function sceneClusterSlice(a,r){const t=Math.max(a,r.near),e=r.orthographic?t-r.near:Math.log2(t/r.near);return Math.min(23,Math.max(0,Math.floor(e*r.scale)))}function sceneClusterSpotOffsets(a,r,t,e,o,s,n){const c=t[e+15];if(!(c>0&&c<Math.PI/2))return!1;const l=Math.cos(c)-.001;if(!(l>0))return!1;const E=t[e+4],h=t[e+5],f=t[e+6],u=E*E+h*h+f*f;if(!(u>1e-8&&u<1e8))return!1;const d=1/Math.sqrt(u),m=Math.sqrt(1-l*l),C=o+s;for(let p=0;p<3;p++){const S=r[p],y=r[p+4],x=r[p+8],b=S*S+y*y+x*x,_=Math.sqrt(b),i=(S*E+y*h+x*f)*d*(p===2?-1:1);n.axis[p]=i;const g=m*Math.sqrt(Math.max(0,b-i*i)),w=i>=l*_?_:Math.max(0,i*l+g),v=-i>=l*_?_:Math.max(0,-i*l+g);a[p*2]=Math.min(C,o*v+s),a[p*2+1]=Math.min(C,o*w+s)}const M=Math.hypot(n.axis[0],n.axis[1],n.axis[2]);if(M>0){for(let p=0;p<3;p++)n.axis[p]/=M;n.cosineSquared=l*l,n.sine=m}return!0}function sceneClusterExtent(a,r,t,e,o,s,n,c){const l=o[s+3],E=o[s+11];a[0]=a[2]=a[4]=0,a[1]=r.columns-1,a[3]=r.rows-1,a[5]=23,c.radiusSquared=c.cosineSquared=0;const h=o[s],f=o[s+1],u=o[s+2];if(l!==2&&l!==3||!(E>0)||!Number.isFinite(E+h+f+u))return;const d=t[0]*h+t[4]*f+t[8]*u+t[12],m=t[1]*h+t[5]*f+t[9]*u+t[13],C=-(t[2]*h+t[6]*f+t[10]*u+t[14]),M=Math.abs(h)+Math.abs(f)+Math.abs(u)+Math.abs(d)+Math.abs(m)+Math.abs(C),p=1e-5*(1+E+M),S=E+p;c.x=d,c.y=m,c.depth=C,c.radiusSquared=S*S,c.padding=p;const y=l===3&&sceneClusterSpotOffsets(n,t,o,s,E,p,c),x=C-(y?n[4]:S),b=C+(y?n[5]:S),_=Math.max(r.near,x),i=Math.min(r.far,b);if(i<_){a[0]=-1;return}if(a[4]=sceneClusterSlice(_,r),a[5]=sceneClusterSlice(i,r),r.orthographic||y||x>r.near){const g=(d-(y?n[0]:S))*e[0],w=(d+(y?n[1]:S))*e[0],v=(m-(y?n[2]:S))*e[5],z=(m+(y?n[3]:S))*e[5],N=r.orthographic?g+e[12]:g/(g<0?_:i)-e[8],P=r.orthographic?w+e[12]:w/(w>0?_:i)-e[8],L=r.orthographic?v+e[13]:v/(v<0?_:i)-e[9],U=r.orthographic?z+e[13]:z/(z>0?_:i)-e[9],R=r.tile,G=Math.floor(((N*.5+.5)*r.width-2)/R),q=Math.floor(((P*.5+.5)*r.width+2)/R),A=Math.floor(((.5-U*.5)*r.height-2)/R),k=Math.floor(((.5-L*.5)*r.height+2)/R);if(q<0||G>=r.columns||k<0||A>=r.rows){a[0]=-1;return}a[0]=Math.max(0,G),a[1]=Math.min(r.columns-1,q),a[2]=Math.max(0,A),a[3]=Math.min(r.rows-1,k)}}function sceneClusterDepth(a,r){return a.orthographic?a.near+r/a.scale:a.near*2**(r/a.scale)}function sceneClusterSlab(a,r,t,e,o,s){const n=t.orthographic?1:o,c=t.orthographic?1:s,l=t.orthographic?-e[12]:e[8],E=t.orthographic?-e[13]:e[9],h=(o+s)*.5,f=(s-o)*.5;for(let u=0;u<t.rows;u++){const d=u*t.tile-2,C=(1-2*(Math.min((u+1)*t.tile,t.height)+2)/t.height+E)/e[5],M=(1-2*d/t.height+E)/e[5],p=Math.min(C*n,C*c),S=Math.max(M*n,M*c),y=(p+S)*.5,x=(S-p)*.5;for(let b=0;b<t.columns;b++){const _=b*t.tile-2,i=Math.min((b+1)*t.tile,t.width)+2,g=(2*_/t.width-1+l)/e[0],w=(2*i/t.width-1+l)/e[0],v=Math.min(g*n,g*c),z=Math.max(w*n,w*c),N=(z-v)*.5;a[r]=(v+z)*.5,a[r+1]=y,a[r+2]=h,a[r+3]=N,a[r+4]=x,a[r+5]=f,a[r+6]=Math.sqrt(N*N+x*x+f*f),r+=SCENE_CLUSTER_VOLUME_FLOATS}}}function sceneClusterVolumes(a,r,t){const e=r.columns*r.rows*SCENE_CLUSTER_VOLUME_FLOATS;for(let o=0;o<24;o++){const s=o===0?r.near:sceneClusterDepth(r,o),n=o+1===24?r.far:sceneClusterDepth(r,o+1),c=Math.max(0,s-1e-4*(1+s)),l=n+1e-4*(1+n);sceneClusterSlab(a,o*e,r,t,c,l)}}function sceneClusterOutsideCone(a,r,t,e,o){const s=t*a.axis[0]+e,n=r+a.padding+a.sine*s,c=Math.max(0,t*t+o-s*s);return n<0||a.cosineSquared*c>n*n}function sceneClusterLocalRow(a,r,t,e,o,s,n){let c=e*SCENE_CLUSTER_VOLUME_FLOATS;const l=s[c+1]-n.y,E=s[c+2]-n.depth,h=Math.max(0,Math.abs(l)-s[c+4]),f=Math.max(0,Math.abs(E)-s[c+5]),u=n.radiusSquared-h*h-f*f;if(u<0)return t;const d=l*n.axis[1]+E*n.axis[2],m=l*l+E*E,C=n.cosineSquared>0;for(let M=e;M<=o;M++,c+=SCENE_CLUSTER_VOLUME_FLOATS){const p=s[c]-n.x,S=Math.max(0,Math.abs(p)-s[c+3]);S*S>u||C&&sceneClusterOutsideCone(n,s[c+6],p,d,m)||(r[t++]=M,a[M]++)}return t}function sceneClusterGlobalRow(a,r,t,e,o){for(let s=e;s<=o;s++)r[t++]=s,a[s]++;return t}function sceneClusterCount(a,r,t,e,o,s,n){if(e[0]<0)return t;const c=o.columns,l=c*o.rows,E=n.radiusSquared>0;for(let h=e[4];h<=e[5];h++)for(let f=e[2];f<=e[3];f++){const u=h*l+f*c,d=u+e[0],m=u+e[1];if(t=E?sceneClusterLocalRow(a,r,t,d,m,s,n):sceneClusterGlobalRow(a,r,t,d,m),t>262144)return t}return t}function sceneClusterFill(a,r,t,e,o){let s=0;for(let n=0;n<o;n++)for(;s<e[n];s++)r[a[t[s]]++]=n}function sceneClusterSame(a,r,t){for(let e=0;e<t;e++)if(a[e]!==r[e])return!1;return!0}function sceneClusterLayout(a,r,t,e){const o=Math.fround(t.near),s=Math.fround(t.far);if(!(o>0&&s>o)||!Number.isFinite(s)||!(e[0]>0&&e[5]>0)||e[11]!==0&&e[11]!==-1)return null;const n=Math.max(32,Math.ceil(Math.max(a,r)/16)),c=Math.ceil(a/n),l=Math.ceil(r/n),E=c*l*24,h=e[11]===0,f=Math.fround(24/(h?s-o:Math.log2(s/o)));return{width:a,height:r,tile:n,columns:c,rows:l,cells:E,near:o,far:s,scale:f,orthographic:h}}function createSceneClusteredLights(a){if(a!==16||!SCENE_CLUSTER_LITTLE_ENDIAN)return()=>({reason:"grid-layout"});let r={reason:"empty"},t=new Uint32Array(0),e=new Uint32Array(0),o=new Uint32Array(0),s=new Float64Array(0),n=new Uint16Array(0),c=new Uint16Array(e.buffer);const l=new Int32Array(6),E=new Float64Array(6),h={x:0,y:0,depth:0,radiusSquared:0,padding:0,axis:new Float64Array(3),cosineSquared:0,sine:0};let f=new Float32Array(0),u=new Float32Array(16),d=new Float32Array(16),m="",C="";return function(p,S,y,x,b,_,i,g){const w=sceneClusterLayout(p,S,y,b);if(!w)return{reason:"camera"};if(i<16)return{reason:"light-count"};if(i>2**16)return{reason:"light-index-limit"};const{near:v,far:z,columns:N,rows:P,cells:L,tile:U,scale:R,orthographic:G}=w,q=p+":"+S+":"+v+":"+z,A=q+":"+i+":"+g,k=q===C&&sceneClusterSame(b,d,16);if(A===m&&k&&sceneClusterSame(x,u,16)&&sceneClusterSame(_,f,i*g))return r;const O=performance.now();m=A,u.set(x),f.length<i*g&&(f=new Float32Array(i*g)),f.set(_.subarray(0,i*g)),k||(s.length<L*SCENE_CLUSTER_VOLUME_FLOATS&&(s=new Float64Array(L*SCENE_CLUSTER_VOLUME_FLOATS)),sceneClusterVolumes(s,w,b),C=q,d.set(b)),t.length<L&&(t=new Uint32Array(L)),o.length<i&&(o=new Uint32Array(i));const X=Math.min(L*i,262144)+N;n.length<X&&(n=new Uint16Array(X)),t.fill(0,0,L);let F=0;for(let T=0;T<i&&(sceneClusterExtent(l,w,x,b,_,T*g,E,h),F=o[T]=sceneClusterCount(t,n,F,l,w,s,h),!(F>262144));T++);if(F>262144||F>L*i*.75)return r={reason:F>262144?"reference-budget":"dense",buildMS:performance.now()-O};let I=2*(8+L+1),B=0;const D=Math.ceil((I+F)/2);e.length<D&&(e=new Uint32Array(2**Math.ceil(Math.log2(D))),c=new Uint16Array(e.buffer)),e.set([N,P,U,G?1:0,24]);const Y=new Float32Array(e.buffer,20,2);Y[0]=v,Y[1]=R;for(let T=0;T<L;T++){const H=t[T];B=Math.max(B,H),e[8+T]=I,t[T]=I,I+=H}return e[8+L]=I,sceneClusterFill(t,c,n,o,i),I&1&&(c[I]=0),r={reason:"",data:e,words:D,cells:L,references:F,max:B,buildMS:performance.now()-O}}}window.__gosx_scene3d_clustered_lights_api={indexBits:16,create:createSceneClusteredLights};const SCENE_ELIO_CLUSTER_GRID_WGSL=`struct GridParams {
projection : vec4<f32>,
viewport : vec4<u32>,
control : vec4<u32>,
edges : array<vec4<f32>, 7>,
};

struct ClusterFrame {
view : mat4x4<f32>,
projection : mat4x4<f32>,
camera : vec3<f32>,
lightCount : u32,
};

struct PackedLight {
position : vec4<f32>,
direction : vec4<f32>,
color : vec4<f32>,
params : vec4<f32>,
other : array<vec4<f32>, 3>,
};

struct CullLight {
sphere : vec4<f32>,
cone : vec4<f32>,
depth : vec4<f32>,
screen : vec4<f32>,
};

@group(0) @binding(0) var<uniform> grid : GridParams;
@group(0) @binding(1) var<storage, read> lights : array<PackedLight>;
@group(0) @binding(2) var<storage, read_write> prepared : array<CullLight>;
@group(0) @binding(3) var<storage, read_write> lists : array<u32>;
@group(0) @binding(4) var<uniform> frame : ClusterFrame;

@compute @workgroup_size(64)
fn prepareLights(@builtin(global_invocation_id) _x : vec3<u32>) {
let id = _x.x;
if ((id >= frame.lightCount)) {
return;
}
if (((id % 2u) == 0u)) {
var _s = 0u;
if (((id + 1u) < frame.lightCount)) {
_s = (id + 1u);
}
lists[((8u + grid.control.z) + (id / 2u))] = (id + (_s * 65536u));
}
let _j = lights[id];
let _d = _j.color.w;
let position = _j.position.xyz;
let _m = _j.position.w;
prepared[id].sphere = vec4<f32>(0.0);
if ((_m != 2.0)) {
if ((_m != 3.0)) {
return;
}
}
if (!(_d > 0.0)) {
return;
}
if (!(_d < 1000000000000000000.0)) {
return;
}
if (!(dot(position, position) < 1000000000000000000000000000000000000.0)) {
return;
}
let p = (frame.view * vec4<f32>(position, 1.0));
if (!(dot(p.xyz, p.xyz) < 1000000000000000000000000000000000000.0)) {
return;
}
let _l = (0.00002 * ((1.0 + _d) + dot((abs(position) + abs(p.xyz)), vec3<f32>(1.0))));
let _e = (_d + _l);
prepared[id].sphere = vec4<f32>(p.x, p.y, -p.z, (_e * _e));
var _f = vec3<f32>(_e);
var _g = vec3<f32>(_e);
var cone = vec4<f32>(0.0);
var _n = 0.0;
let _o = _j.direction.xyz;
let _t = dot(_o, _o);
let _p = _j.params.w;
var _k = (_m == 3.0);
if (!(_p > 0.0)) {
_k = false;
}
if (!(_p < 1.5707963)) {
_k = false;
}
if (!(_t > 0.00000001)) {
_k = false;
}
if (!(_t < 100000000.0)) {
_k = false;
}
if (_k) {
let _a = (cos(_p) - 0.0012);
if ((_a > 0.0)) {
let a = (frame.view * vec4<f32>(_o, 0.0));
let _b = normalize(vec3<f32>(a.x, a.y, -a.z));
_n = sqrt(max(0.0, (1.0 - (_a * _a))));
cone = vec4<f32>(_b, (_a * _a));
let _u = (_n * sqrt(max(vec3<f32>(0.0), (vec3<f32>(1.0) - (_b * _b)))));
_g = max(vec3<f32>(0.0), ((_b * _a) + _u));
_f = max(vec3<f32>(0.0), ((-_b * _a) + _u));
for (var _c : u32 = 0u; (_c < 3u); _c = (_c + 1u)) {
if ((_b[_c] >= _a)) {
_g[_c] = 1.0;
}
if ((-_b[_c] >= _a)) {
_f[_c] = 1.0;
}
}
_g = min(vec3<f32>(_e), ((_g * _d) + vec3<f32>(_l)));
_f = min(vec3<f32>(_e), ((_f * _d) + vec3<f32>(_l)));
}
}
let _v = (-p.z - _f.z);
let _w = (-p.z + _g.z);
prepared[id].cone = cone;
prepared[id].depth = vec4<f32>(_v, _w, _n, _l);
let lo = ((p.xy - _f.xy) * grid.projection.xy);
let hi = ((p.xy + _g.xy) * grid.projection.xy);
var _h = vec2<f32>(-2.0);
var _i = vec2<f32>(2.0);
if ((grid.control.y != 0u)) {
_h = (lo - grid.projection.zw);
_i = (hi - grid.projection.zw);
} else {
let _q = max(grid.edges[0][0], _v);
let _r = min(grid.edges[6][0], _w);
if ((_r >= _q)) {
_h = (min((lo / _q), (lo / _r)) - grid.projection.zw);
_i = (max((hi / _q), (hi / _r)) - grid.projection.zw);
}
}
_h = (_h - (0.00002 * (vec2<f32>(1.0) + abs(_h))));
_i = (_i + (0.00002 * (vec2<f32>(1.0) + abs(_i))));
prepared[id].screen = vec4<f32>(_h, _i);
}

@compute @workgroup_size(32)
fn buildGrid(@builtin(global_invocation_id) _ac : vec3<u32>) {
let _d = _ac.x;
if ((_d >= grid.control.z)) {
return;
}
let _s = grid.control.w;
let _g = (2u * _s);
let _t = (8u + grid.control.z);
let _h = ((_t + 128u) + (_d * _s));
let _i = grid.viewport.w;
let _ad = (_i * grid.control.x);
let _j = (_d / _ad);
let _u = ((_d / _i) % grid.control.x);
let _v = (_d % _i);
let _e = grid.viewport.z;
let _w = (_j + 1u);
let _x = grid.edges[(_j / 4u)][(_j % 4u)];
let _y = grid.edges[(_w / 4u)][(_w % 4u)];
let z0 = max(0.0, (_x - (0.0001 * (1.0 + _x))));
let z1 = (_y + (0.0001 * (1.0 + _y)));
let _ae = (f32((_v * _e)) - 2.0);
let _af = (f32(min(((_v + 1u) * _e), grid.viewport.x)) + 2.0);
let _ag = (f32((_u * _e)) - 2.0);
let _ah = (f32(min(((_u + 1u) * _e), grid.viewport.y)) + 2.0);
let _k = vec2<f32>((((2.0 * _ae) / f32(grid.viewport.x)) - 1.0), (1.0 - ((2.0 * _ah) / f32(grid.viewport.y))));
let _l = vec2<f32>((((2.0 * _af) / f32(grid.viewport.x)) - 1.0), (1.0 - ((2.0 * _ag) / f32(grid.viewport.y))));
let _m = ((_k + grid.projection.zw) / grid.projection.xy);
let _n = ((_l + grid.projection.zw) / grid.projection.xy);
var lo = _m;
var hi = _n;
if ((grid.control.y == 0u)) {
lo = min((_m * z0), (_m * z1));
hi = max((_n * z0), (_n * z1));
}
let _z = vec3<f32>(lo, z0);
let _ai = vec3<f32>(hi, z1);
let _o = ((_ai - _z) * 0.5);
let _aj = (_z + _o);
let _ak = length(_o);
var _c = 0u;
var _p = 0u;
for (var id : u32 = 0u; (id < frame.lightCount); id = (id + 1u)) {
let _a = prepared[id];
var _b = true;
if ((_a.sphere.w > 0.0)) {
if ((z1 < _a.depth.x)) {
_b = false;
}
if ((z0 > _a.depth.y)) {
_b = false;
}
if ((_l.x < _a.screen.x)) {
_b = false;
}
if ((_l.y < _a.screen.y)) {
_b = false;
}
if ((_k.x > _a.screen.z)) {
_b = false;
}
if ((_k.y > _a.screen.w)) {
_b = false;
}
if (_b) {
let _f = (_aj - _a.sphere.xyz);
let _aa = max((abs(_f) - _o), vec3<f32>(0.0));
if ((dot(_aa, _aa) > _a.sphere.w)) {
_b = false;
}
if (_b) {
if ((_a.cone.w > 0.0)) {
let _q = dot(_f, _a.cone.xyz);
let _r = ((_ak + _a.depth.w) + (_a.depth.z * _q));
let _al = max(0.0, (dot(_f, _f) - (_q * _q)));
if ((_r < 0.0)) {
_b = false;
}
if (((_a.cone.w * _al) > (_r * _r))) {
_b = false;
}
}
}
}
}
if (_b) {
if ((_c < _g)) {
if (((_c % 2u) == 0u)) {
_p = id;
} else {
lists[(_h + (_c / 2u))] = (_p + (id * 65536u));
}
}
_c = (_c + 1u);
}
}
if ((_c < _g)) {
if (((_c % 2u) == 1u)) {
lists[(_h + (_c / 2u))] = _p;
}
}
var _ab = _h;
if ((_c > _g)) {
_ab = _t;
_c = frame.lightCount;
}
lists[(8u + _d)] = ((2u * _ab) + (_c * 1048576u));
}
`,SCENE_CLUSTER_GPU_LIGHTS=256,SCENE_CLUSTER_GPU_FALLBACK_WORDS=SCENE_CLUSTER_GPU_LIGHTS/2,SCENE_CLUSTER_GPU_PARAMS=160;function writeSceneClusterGPUConfig(a,r,t,e,o,s){const n=new Float32Array(SCENE_CLUSTER_GPU_PARAMS/4),c=new Uint32Array(n.buffer);n.set([o[0],o[5],e.orthographic?-o[12]:o[8],e.orthographic?-o[13]:o[9]]),c.set([e.width,e.height,e.tile,e.columns,e.rows,e.orthographic?1:0,e.cells,s],4);for(let E=0;E<=24;E++)n[12+E]=E===24?e.far:sceneClusterDepth(e,E);const l=new Uint32Array(8);return l.set([e.columns,e.rows,e.tile,e.orthographic?1:0,24,0,0,s]),new Float32Array(l.buffer).set([e.near,e.scale],5),a.queue.writeBuffer(r,0,n),a.queue.writeBuffer(t,0,l),n.byteLength+l.byteLength}function createSceneElioClusterGrid(a,r,t){const e=a.createShaderModule({label:"gosx-elio-cluster-grid",code:SCENE_ELIO_CLUSTER_GRID_WGSL}),o=a.createBindGroupLayout({entries:["uniform","read-only-storage","storage","storage","uniform"].map((_,i)=>({binding:i,visibility:GPUShaderStage.COMPUTE,buffer:{type:_}}))}),s=a.createPipelineLayout({bindGroupLayouts:[o]}),n=["prepareLights","buildGrid"].map(_=>r(a,"compute",{label:"gosx-elio-cluster-grid-"+_,layout:s,compute:{module:e,entryPoint:_}})),c=new Float32Array(16),l=new Float32Array(16),E=_=>{_&&(a.queue?.onSubmittedWorkDone?a.queue.onSubmittedWorkDone().then(()=>{try{_.destroy()}catch{}},()=>{try{_.destroy()}catch{}}):_.destroy())};a.lost?.then?.(()=>{x=!0,u=f=h=d=m=C=y=null},()=>{});let h,f,u,d,m,C,M="",p=-1,S=0,y,x=!1;function b(_){if(x||_.count<16||_.count>SCENE_CLUSTER_GPU_LIGHTS||n.some(U=>t.get(U)?.ready!==!0))return null;const i=sceneClusterLayout(_.width,_.height,_.camera,_.projection);if(!i||!i.cells||!Number.isFinite(i.scale))return null;const g=_.count>128?64:32,w=(8+SCENE_CLUSTER_GPU_FALLBACK_WORDS+i.cells*(1+g))*4;if(w>a.limits.maxStorageBufferBindingSize||w/2>2**20)return null;const v=i.width+":"+i.height+":"+i.near+":"+i.far+":"+g,z=v===M&&sceneClusterSame(_.projection,c,16),N=m===_.lights&&C===_.frame;if(z&&N&&p===_.lightRevision&&S===_.count&&sceneClusterSame(_.view,l,16))return y;const P=performance.now();if(h||(h=a.createBuffer({label:"gosx-elio-cluster-params",size:SCENE_CLUSTER_GPU_PARAMS,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})),f||(f=a.createBuffer({label:"gosx-elio-cluster-view-lights",size:SCENE_CLUSTER_GPU_LIGHTS*64,usage:GPUBufferUsage.STORAGE})),!u||u.size<w){const U=a.createBuffer({label:"gosx-elio-cluster-grid",size:w,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});E(u),u=U,d=null}(!d||!N)&&(d=a.createBindGroup({layout:o,entries:[h,_.lights,f,u,_.frame].map((U,R)=>({binding:R,resource:{buffer:U}}))}),m=_.lights,C=_.frame);const L=z?0:writeSceneClusterGPUConfig(a,h,u,i,_.projection,g);for(let U=0;U<2;U++){const R=U===0,G=_.timestamps(R?"cluster-begin":"cluster-end"),q=R?"gosx-elio-cluster-prepare":"gosx-elio-cluster-build",A=_.encoder.beginComputePass(G?{label:q,timestampWrites:G}:{label:q});A.setPipeline(t.get(n[U]).pipeline||n[U]),A.setBindGroup(0,d),A.dispatchWorkgroups(Math.ceil(R?_.count/64:i.cells/32)),A.end()}return M=v,c.set(_.projection),l.set(_.view),p=_.lightRevision,S=_.count,y={builder:"elio",reason:"",buffer:u,cells:i.cells,words:w/4,buildMS:performance.now()-P,inputBytes:L}}return{build:b,dispose(){x=!0,u?.destroy(),f?.destroy(),h?.destroy(),u=f=h=d=m=C=y=null}}}window.__gosx_scene3d_clustered_lights_api.createGPU=createSceneElioClusterGrid;
