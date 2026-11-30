const SCENE_CLUSTER_SLICES=24,SCENE_CLUSTER_HEADER=8,SCENE_CLUSTER_MAX_REFERENCES=262144,SCENE_CLUSTER_INDEX_BITS=16,SCENE_CLUSTER_LITTLE_ENDIAN=new Uint8Array(new Uint16Array([1]).buffer)[0]===1,SCENE_CLUSTER_VOLUME_FLOATS=7;function sceneClusterSlice(n,r){const t=Math.max(n,r.near),e=r.orthographic?t-r.near:Math.log2(t/r.near);return Math.min(23,Math.max(0,Math.floor(e*r.scale)))}function sceneClusterSpotOffsets(n,r,t,e,s,i,a){const o=t[e+15];if(!(o>0&&o<Math.PI/2))return!1;const c=Math.cos(o)-.001;if(!(c>0))return!1;const f=t[e+4],d=t[e+5],u=t[e+6],p=f*f+d*d+u*u;if(!(p>1e-8&&p<1e8))return!1;const C=1/Math.sqrt(p),x=Math.sqrt(1-c*c),w=s+i;for(let E=0;E<3;E++){const g=r[E],M=r[E+4],l=r[E+8],S=g*g+M*M+l*l,m=Math.sqrt(S),h=(g*f+M*d+l*u)*C*(E===2?-1:1);a.axis[E]=h;const _=x*Math.sqrt(Math.max(0,S-h*h)),L=h>=c*m?m:Math.max(0,h*c+_),v=-h>=c*m?m:Math.max(0,-h*c+_);n[E*2]=Math.min(w,s*v+i),n[E*2+1]=Math.min(w,s*L+i)}const U=Math.hypot(a.axis[0],a.axis[1],a.axis[2]);if(U>0){for(let E=0;E<3;E++)a.axis[E]/=U;a.cosineSquared=c*c,a.sine=x}return!0}function sceneClusterExtent(n,r,t,e,s,i,a,o){const c=s[i+3],f=s[i+11];n[0]=n[2]=n[4]=0,n[1]=r.columns-1,n[3]=r.rows-1,n[5]=23,o.radiusSquared=o.cosineSquared=0;const d=s[i],u=s[i+1],p=s[i+2];if(c!==2&&c!==3||!(f>0)||!Number.isFinite(f+d+u+p))return;const C=t[0]*d+t[4]*u+t[8]*p+t[12],x=t[1]*d+t[5]*u+t[9]*p+t[13],w=-(t[2]*d+t[6]*u+t[10]*p+t[14]),U=Math.abs(d)+Math.abs(u)+Math.abs(p)+Math.abs(C)+Math.abs(x)+Math.abs(w),E=1e-5*(1+f+U),g=f+E;o.x=C,o.y=x,o.depth=w,o.radiusSquared=g*g,o.padding=E;const M=c===3&&sceneClusterSpotOffsets(a,t,s,i,f,E,o),l=w-(M?a[4]:g),S=w+(M?a[5]:g),m=Math.max(r.near,l),h=Math.min(r.far,S);if(h<m){n[0]=-1;return}if(n[4]=sceneClusterSlice(m,r),n[5]=sceneClusterSlice(h,r),r.orthographic||M||l>r.near){const _=(C-(M?a[0]:g))*e[0],L=(C+(M?a[1]:g))*e[0],v=(x-(M?a[2]:g))*e[5],R=(x+(M?a[3]:g))*e[5],z=r.orthographic?_+e[12]:_/(_<0?m:h)-e[8],b=r.orthographic?L+e[12]:L/(L>0?m:h)-e[8],y=r.orthographic?v+e[13]:v/(v<0?m:h)-e[9],F=r.orthographic?R+e[13]:R/(R>0?m:h)-e[9],A=r.tile,T=Math.floor(((z*.5+.5)*r.width-2)/A),G=Math.floor(((b*.5+.5)*r.width+2)/A),P=Math.floor(((.5-F*.5)*r.height-2)/A),B=Math.floor(((.5-y*.5)*r.height+2)/A);if(G<0||T>=r.columns||B<0||P>=r.rows){n[0]=-1;return}n[0]=Math.max(0,T),n[1]=Math.min(r.columns-1,G),n[2]=Math.max(0,P),n[3]=Math.min(r.rows-1,B)}}function sceneClusterDepth(n,r){return n.orthographic?n.near+r/n.scale:n.near*2**(r/n.scale)}function sceneClusterSlab(n,r,t,e,s,i){const a=t.orthographic?1:s,o=t.orthographic?1:i,c=t.orthographic?-e[12]:e[8],f=t.orthographic?-e[13]:e[9],d=(s+i)*.5,u=(i-s)*.5;for(let p=0;p<t.rows;p++){const C=p*t.tile-2,w=(1-2*(Math.min((p+1)*t.tile,t.height)+2)/t.height+f)/e[5],U=(1-2*C/t.height+f)/e[5],E=Math.min(w*a,w*o),g=Math.max(U*a,U*o),M=(E+g)*.5,l=(g-E)*.5;for(let S=0;S<t.columns;S++){const m=S*t.tile-2,h=Math.min((S+1)*t.tile,t.width)+2,_=(2*m/t.width-1+c)/e[0],L=(2*h/t.width-1+c)/e[0],v=Math.min(_*a,_*o),R=Math.max(L*a,L*o),z=(R-v)*.5;n[r]=(v+R)*.5,n[r+1]=M,n[r+2]=d,n[r+3]=z,n[r+4]=l,n[r+5]=u,n[r+6]=Math.sqrt(z*z+l*l+u*u),r+=SCENE_CLUSTER_VOLUME_FLOATS}}}function sceneClusterVolumes(n,r,t){const e=r.columns*r.rows*SCENE_CLUSTER_VOLUME_FLOATS;for(let s=0;s<24;s++){const i=s===0?r.near:sceneClusterDepth(r,s),a=s+1===24?r.far:sceneClusterDepth(r,s+1),o=Math.max(0,i-1e-4*(1+i)),c=a+1e-4*(1+a);sceneClusterSlab(n,s*e,r,t,o,c)}}function sceneClusterOutsideCone(n,r,t,e,s){const i=t*n.axis[0]+e,a=r+n.padding+n.sine*i,o=Math.max(0,t*t+s-i*i);return a<0||n.cosineSquared*o>a*a}function sceneClusterLocalRow(n,r,t,e,s,i,a){let o=e*SCENE_CLUSTER_VOLUME_FLOATS;const c=i[o+1]-a.y,f=i[o+2]-a.depth,d=Math.max(0,Math.abs(c)-i[o+4]),u=Math.max(0,Math.abs(f)-i[o+5]),p=a.radiusSquared-d*d-u*u;if(p<0)return t;const C=c*a.axis[1]+f*a.axis[2],x=c*c+f*f,w=a.cosineSquared>0;for(let U=e;U<=s;U++,o+=SCENE_CLUSTER_VOLUME_FLOATS){const E=i[o]-a.x,g=Math.max(0,Math.abs(E)-i[o+3]);g*g>p||w&&sceneClusterOutsideCone(a,i[o+6],E,C,x)||(r[t++]=U,n[U]++)}return t}function sceneClusterGlobalRow(n,r,t,e,s){for(let i=e;i<=s;i++)r[t++]=i,n[i]++;return t}function sceneClusterCount(n,r,t,e,s,i,a){if(e[0]<0)return t;const o=s.columns,c=o*s.rows,f=a.radiusSquared>0;for(let d=e[4];d<=e[5];d++)for(let u=e[2];u<=e[3];u++){const p=d*c+u*o,C=p+e[0],x=p+e[1];if(t=f?sceneClusterLocalRow(n,r,t,C,x,i,a):sceneClusterGlobalRow(n,r,t,C,x),t>262144)return t}return t}function sceneClusterFill(n,r,t,e,s){let i=0;for(let a=0;a<s;a++)for(;i<e[a];i++)r[n[t[i]]++]=a}function sceneClusterSame(n,r,t){for(let e=0;e<t;e++)if(n[e]!==r[e])return!1;return!0}function sceneClusterLayout(n,r,t,e){const s=Math.fround(t.near),i=Math.fround(t.far);if(!(s>0&&i>s)||!Number.isFinite(i)||!(e[0]>0&&e[5]>0)||e[11]!==0&&e[11]!==-1)return null;const a=Math.max(32,Math.ceil(Math.max(n,r)/16)),o=Math.ceil(n/a),c=Math.ceil(r/a),f=o*c*24,d=e[11]===0,u=Math.fround(24/(d?i-s:Math.log2(i/s)));return{width:n,height:r,tile:a,columns:o,rows:c,cells:f,near:s,far:i,scale:u,orthographic:d}}function createSceneClusteredLights(n){if(n!==16||!SCENE_CLUSTER_LITTLE_ENDIAN)return()=>({reason:"grid-layout"});let r={reason:"empty"},t=new Uint32Array(0),e=new Uint32Array(0),s=new Uint32Array(0),i=new Float64Array(0),a=new Uint16Array(0),o=new Uint16Array(e.buffer);const c=new Int32Array(6),f=new Float64Array(6),d={x:0,y:0,depth:0,radiusSquared:0,padding:0,axis:new Float64Array(3),cosineSquared:0,sine:0};let u=new Float32Array(0),p=new Float32Array(16),C=new Float32Array(16),x="",w="";return function(E,g,M,l,S,m,h,_){const L=sceneClusterLayout(E,g,M,S);if(!L)return{reason:"camera"};if(h<16)return{reason:"light-count"};if(h>2**16)return{reason:"light-index-limit"};const{near:v,far:R,columns:z,rows:b,cells:y,tile:F,scale:A,orthographic:T}=L,G=E+":"+g+":"+v+":"+R,P=G+":"+h+":"+_,B=G===w&&sceneClusterSame(S,C,16);if(P===x&&B&&sceneClusterSame(l,p,16)&&sceneClusterSame(m,u,h*_))return r;const O=performance.now();x=P,p.set(l),u.length<h*_&&(u=new Float32Array(h*_)),u.set(m.subarray(0,h*_)),B||(i.length<y*SCENE_CLUSTER_VOLUME_FLOATS&&(i=new Float64Array(y*SCENE_CLUSTER_VOLUME_FLOATS)),sceneClusterVolumes(i,L,S),w=G,C.set(S)),t.length<y&&(t=new Uint32Array(y)),s.length<h&&(s=new Uint32Array(h));const X=Math.min(y*h,262144)+z;a.length<X&&(a=new Uint16Array(X)),t.fill(0,0,y);let I=0;for(let N=0;N<h&&(sceneClusterExtent(c,L,l,S,m,N*_,f,d),I=s[N]=sceneClusterCount(t,a,I,c,L,i,d),!(I>262144));N++);if(I>262144||I>y*h*.75)return r={reason:I>262144?"reference-budget":"dense",buildMS:performance.now()-O};let k=2*(8+y+1),q=0;const D=Math.ceil((k+I)/2);e.length<D&&(e=new Uint32Array(2**Math.ceil(Math.log2(D))),o=new Uint16Array(e.buffer)),e.set([z,b,F,T?1:0,24]);const Y=new Float32Array(e.buffer,20,2);Y[0]=v,Y[1]=A;for(let N=0;N<y;N++){const H=t[N];q=Math.max(q,H),e[8+N]=k,t[N]=k,k+=H}return e[8+y]=k,sceneClusterFill(t,o,a,s,h),k&1&&(o[k]=0),r={reason:"",data:e,words:D,cells:y,references:I,max:q,buildMS:performance.now()-O}}}window.__gosx_scene3d_clustered_lights_api={indexBits:16,create:createSceneClusteredLights};const SCENE_ELIO_CLUSTER_GRID_WGSL=`struct GridParams {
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
fn prepareLights(@builtin(global_invocation_id) gid : vec3<u32>) {
  let id = gid.x;
  if ((id >= frame.lightCount)) {
    return;
  }
  if (((id % 2u) == 0u)) {
    var odd = 0u;
    if (((id + 1u) < frame.lightCount)) {
      odd = (id + 1u);
    }
    lists[((8u + grid.control.z) + (id / 2u))] = (id + (odd * 65536u));
  }
  let light = lights[id];
  let range = light.color.w;
  let position = light.position.xyz;
  let kind = light.position.w;
  prepared[id].sphere = vec4<f32>(0.0);
  if ((kind != 2.0)) {
    if ((kind != 3.0)) {
      return;
    }
  }
  if (!(range > 0.0)) {
    return;
  }
  if (!(range < 1000000000000000000.0)) {
    return;
  }
  if (!(dot(position, position) < 1000000000000000000000000000000000000.0)) {
    return;
  }
  let p = (frame.view * vec4<f32>(position, 1.0));
  if (!(dot(p.xyz, p.xyz) < 1000000000000000000000000000000000000.0)) {
    return;
  }
  let padding = (0.00002 * ((1.0 + range) + dot((abs(position) + abs(p.xyz)), vec3<f32>(1.0))));
  let radius = (range + padding);
  prepared[id].sphere = vec4<f32>(p.x, p.y, -p.z, (radius * radius));
  var back = vec3<f32>(radius);
  var front = vec3<f32>(radius);
  var cone = vec4<f32>(0.0);
  var sine = 0.0;
  let axis = light.direction.xyz;
  let axis2 = dot(axis, axis);
  let angle = light.params.w;
  var spot = (kind == 3.0);
  if (!(angle > 0.0)) {
    spot = false;
  }
  if (!(angle < 1.5707963)) {
    spot = false;
  }
  if (!(axis2 > 0.00000001)) {
    spot = false;
  }
  if (!(axis2 < 100000000.0)) {
    spot = false;
  }
  if (spot) {
    let cosine = (cos(angle) - 0.0012);
    if ((cosine > 0.0)) {
      let a = (frame.view * vec4<f32>(axis, 0.0));
      let dir = normalize(vec3<f32>(a.x, a.y, -a.z));
      sine = sqrt(max(0.0, (1.0 - (cosine * cosine))));
      cone = vec4<f32>(dir, (cosine * cosine));
      let rim = (sine * sqrt(max(vec3<f32>(0.0), (vec3<f32>(1.0) - (dir * dir)))));
      front = max(vec3<f32>(0.0), ((dir * cosine) + rim));
      back = max(vec3<f32>(0.0), ((-dir * cosine) + rim));
      for (var axisIndex : u32 = 0u; (axisIndex < 3u); axisIndex = (axisIndex + 1u)) {
        if ((dir[axisIndex] >= cosine)) {
          front[axisIndex] = 1.0;
        }
        if ((-dir[axisIndex] >= cosine)) {
          back[axisIndex] = 1.0;
        }
      }
      front = min(vec3<f32>(radius), ((front * range) + vec3<f32>(padding)));
      back = min(vec3<f32>(radius), ((back * range) + vec3<f32>(padding)));
    }
  }
  let depthMin = (-p.z - back.z);
  let depthMax = (-p.z + front.z);
  prepared[id].cone = cone;
  prepared[id].depth = vec4<f32>(depthMin, depthMax, sine, padding);
  let lo = ((p.xy - back.xy) * grid.projection.xy);
  let hi = ((p.xy + front.xy) * grid.projection.xy);
  var low = vec2<f32>(-2.0);
  var high = vec2<f32>(2.0);
  if ((grid.control.y != 0u)) {
    low = (lo - grid.projection.zw);
    high = (hi - grid.projection.zw);
  } else {
    let near = max(grid.edges[0][0], depthMin);
    let far = min(grid.edges[6][0], depthMax);
    if ((far >= near)) {
      low = (min((lo / near), (lo / far)) - grid.projection.zw);
      high = (max((hi / near), (hi / far)) - grid.projection.zw);
    }
  }
  low = (low - (0.00002 * (vec2<f32>(1.0) + abs(low))));
  high = (high + (0.00002 * (vec2<f32>(1.0) + abs(high))));
  prepared[id].screen = vec4<f32>(low, high);
}

@compute @workgroup_size(32)
fn buildGrid(@builtin(global_invocation_id) gid : vec3<u32>) {
  let cell = gid.x;
  if ((cell >= grid.control.z)) {
    return;
  }
  let stride = grid.control.w;
  let limit = (2u * stride);
  let overflowStart = (8u + grid.control.z);
  let offset = ((overflowStart + 128u) + (cell * stride));
  let columns = grid.viewport.w;
  let plane = (columns * grid.control.x);
  let slice = (cell / plane);
  let row = ((cell / columns) % grid.control.x);
  let col = (cell % columns);
  let tile = grid.viewport.z;
  let nextSlice = (slice + 1u);
  let near = grid.edges[(slice / 4u)][(slice % 4u)];
  let far = grid.edges[(nextSlice / 4u)][(nextSlice % 4u)];
  let z0 = max(0.0, (near - (0.0001 * (1.0 + near))));
  let z1 = (far + (0.0001 * (1.0 + far)));
  let left = (f32((col * tile)) - 2.0);
  let right = (f32(min(((col + 1u) * tile), grid.viewport.x)) + 2.0);
  let top = (f32((row * tile)) - 2.0);
  let bottom = (f32(min(((row + 1u) * tile), grid.viewport.y)) + 2.0);
  let screenMin = vec2<f32>((((2.0 * left) / f32(grid.viewport.x)) - 1.0), (1.0 - ((2.0 * bottom) / f32(grid.viewport.y))));
  let screenMax = vec2<f32>((((2.0 * right) / f32(grid.viewport.x)) - 1.0), (1.0 - ((2.0 * top) / f32(grid.viewport.y))));
  let low = ((screenMin + grid.projection.zw) / grid.projection.xy);
  let high = ((screenMax + grid.projection.zw) / grid.projection.xy);
  var lo = low;
  var hi = high;
  if ((grid.control.y == 0u)) {
    lo = min((low * z0), (low * z1));
    hi = max((high * z0), (high * z1));
  }
  let minCorner = vec3<f32>(lo, z0);
  let maxCorner = vec3<f32>(hi, z1);
  let extent = ((maxCorner - minCorner) * 0.5);
  let center = (minCorner + extent);
  let cellRadius = length(extent);
  var count = 0u;
  var even = 0u;
  for (var id : u32 = 0u; (id < frame.lightCount); id = (id + 1u)) {
    let light = prepared[id];
    var keep = true;
    if ((light.sphere.w > 0.0)) {
      if ((z1 < light.depth.x)) {
        keep = false;
      }
      if ((z0 > light.depth.y)) {
        keep = false;
      }
      if ((screenMax.x < light.screen.x)) {
        keep = false;
      }
      if ((screenMax.y < light.screen.y)) {
        keep = false;
      }
      if ((screenMin.x > light.screen.z)) {
        keep = false;
      }
      if ((screenMin.y > light.screen.w)) {
        keep = false;
      }
      if (keep) {
        let delta = (center - light.sphere.xyz);
        let outside = max((abs(delta) - extent), vec3<f32>(0.0));
        if ((dot(outside, outside) > light.sphere.w)) {
          keep = false;
        }
        if (keep) {
          if ((light.cone.w > 0.0)) {
            let axial = dot(delta, light.cone.xyz);
            let reach = ((cellRadius + light.depth.w) + (light.depth.z * axial));
            let radial2 = max(0.0, (dot(delta, delta) - (axial * axial)));
            if ((reach < 0.0)) {
              keep = false;
            }
            if (((light.cone.w * radial2) > (reach * reach))) {
              keep = false;
            }
          }
        }
      }
    }
    if (keep) {
      if ((count < limit)) {
        if (((count % 2u) == 0u)) {
          even = id;
        } else {
          lists[(offset + (count / 2u))] = (even + (id * 65536u));
        }
      }
      count = (count + 1u);
    }
  }
  if ((count < limit)) {
    if (((count % 2u) == 1u)) {
      lists[(offset + (count / 2u))] = even;
    }
  }
  var start = offset;
  if ((count > limit)) {
    start = overflowStart;
    count = frame.lightCount;
  }
  lists[(8u + cell)] = ((2u * start) + (count * 1048576u));
}
`,SCENE_CLUSTER_GPU_LIGHTS=256,SCENE_CLUSTER_GPU_FALLBACK_WORDS=SCENE_CLUSTER_GPU_LIGHTS/2,SCENE_CLUSTER_GPU_PARAMS=160;function writeSceneClusterGPUConfig(n,r,t,e,s,i){const a=new Float32Array(SCENE_CLUSTER_GPU_PARAMS/4),o=new Uint32Array(a.buffer);a.set([s[0],s[5],e.orthographic?-s[12]:s[8],e.orthographic?-s[13]:s[9]]),o.set([e.width,e.height,e.tile,e.columns,e.rows,e.orthographic?1:0,e.cells,i],4);for(let f=0;f<=24;f++)a[12+f]=f===24?e.far:sceneClusterDepth(e,f);const c=new Uint32Array(8);return c.set([e.columns,e.rows,e.tile,e.orthographic?1:0,24,0,0,i]),new Float32Array(c.buffer).set([e.near,e.scale],5),n.queue.writeBuffer(r,0,a),n.queue.writeBuffer(t,0,c),a.byteLength+c.byteLength}function createSceneElioClusterGrid(n,r,t){const e=n.createShaderModule({label:"gosx-elio-cluster-grid",code:SCENE_ELIO_CLUSTER_GRID_WGSL}),s=n.createBindGroupLayout({entries:["uniform","read-only-storage","storage","storage","uniform"].map((l,S)=>({binding:S,visibility:GPUShaderStage.COMPUTE,buffer:{type:l}}))}),i=n.createPipelineLayout({bindGroupLayouts:[s]}),a=["prepareLights","buildGrid"].map(l=>r(n,"compute",{label:"gosx-elio-cluster-grid-"+l,layout:i,compute:{module:e,entryPoint:l}})),o=new Float32Array(16),c=new Float32Array(16);let f,d,u,p,C,x,w="",U=-1,E=0,g;function M(l){if(l.count<16||l.count>SCENE_CLUSTER_GPU_LIGHTS||a.some(b=>t.get(b)?.ready!==!0))return null;const S=sceneClusterLayout(l.width,l.height,l.camera,l.projection);if(!S||!S.cells||!Number.isFinite(S.scale))return null;const m=l.count>128?64:32,h=(8+SCENE_CLUSTER_GPU_FALLBACK_WORDS+S.cells*(1+m))*4;if(h>n.limits.maxStorageBufferBindingSize||h/2>2**20)return null;const _=S.width+":"+S.height+":"+S.near+":"+S.far+":"+m,L=_===w&&sceneClusterSame(l.projection,o,16),v=C===l.lights&&x===l.frame;if(L&&v&&U===l.lightRevision&&E===l.count&&sceneClusterSame(l.view,c,16))return g;const R=performance.now();if(f||(f=n.createBuffer({label:"gosx-elio-cluster-params",size:SCENE_CLUSTER_GPU_PARAMS,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})),d||(d=n.createBuffer({label:"gosx-elio-cluster-view-lights",size:SCENE_CLUSTER_GPU_LIGHTS*64,usage:GPUBufferUsage.STORAGE})),!u||u.size<h){const b=n.createBuffer({label:"gosx-elio-cluster-grid",size:h,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});u?.destroy(),u=b,p=null}(!p||!v)&&(p=n.createBindGroup({layout:s,entries:[f,l.lights,d,u,l.frame].map((b,y)=>({binding:y,resource:{buffer:b}}))}),C=l.lights,x=l.frame);const z=L?0:writeSceneClusterGPUConfig(n,f,u,S,l.projection,m);for(let b=0;b<2;b++){const y=b===0,F=l.timestamps(y?"cluster-begin":"cluster-end"),A=y?"gosx-elio-cluster-prepare":"gosx-elio-cluster-build",T=l.encoder.beginComputePass(F?{label:A,timestampWrites:F}:{label:A});T.setPipeline(t.get(a[b]).pipeline||a[b]),T.setBindGroup(0,p),T.dispatchWorkgroups(Math.ceil(y?l.count/64:S.cells/32)),T.end()}return w=_,o.set(l.projection),c.set(l.view),U=l.lightRevision,E=l.count,g={builder:"elio",reason:"",buffer:u,cells:S.cells,words:h/4,buildMS:performance.now()-R,inputBytes:z}}return{build:M,dispose(){u?.destroy(),d?.destroy(),f?.destroy(),u=d=f=p=C=x=g=null}}}window.__gosx_scene3d_clustered_lights_api.createGPU=createSceneElioClusterGrid;
