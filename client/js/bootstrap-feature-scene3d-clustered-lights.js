const SCENE_CLUSTER_SLICES=24,SCENE_CLUSTER_HEADER=8,SCENE_CLUSTER_MAX_REFERENCES=262144,SCENE_CLUSTER_INDEX_BITS=16,SCENE_CLUSTER_LITTLE_ENDIAN=new Uint8Array(new Uint16Array([1]).buffer)[0]===1,SCENE_CLUSTER_VOLUME_FLOATS=7;function sceneClusterSlice(n,r){const t=Math.max(n,r.near),e=r.orthographic?t-r.near:Math.log2(t/r.near);return Math.min(23,Math.max(0,Math.floor(e*r.scale)))}function sceneClusterSpotOffsets(n,r,t,e,o,i,a){const c=t[e+15];if(!(c>0&&c<Math.PI/2))return!1;const u=Math.cos(c)-.001;if(!(u>0))return!1;const p=t[e+4],d=t[e+5],f=t[e+6],h=p*p+d*d+f*f;if(!(h>1e-8&&h<1e8))return!1;const g=1/Math.sqrt(h),m=Math.sqrt(1-u*u),C=o+i;for(let E=0;E<3;E++){const S=r[E],x=r[E+4],w=r[E+8],M=S*S+x*x+w*w,s=Math.sqrt(M),l=(S*p+x*d+w*f)*g*(E===2?-1:1);a.axis[E]=l;const y=m*Math.sqrt(Math.max(0,M-l*l)),_=l>=u*s?s:Math.max(0,l*u+y),R=-l>=u*s?s:Math.max(0,-l*u+y);n[E*2]=Math.min(C,o*R+i),n[E*2+1]=Math.min(C,o*_+i)}const L=Math.hypot(a.axis[0],a.axis[1],a.axis[2]);if(L>0){for(let E=0;E<3;E++)a.axis[E]/=L;a.cosineSquared=u*u,a.sine=m}return!0}function sceneClusterExtent(n,r,t,e,o,i,a,c){const u=o[i+3],p=o[i+11];n[0]=n[2]=n[4]=0,n[1]=r.columns-1,n[3]=r.rows-1,n[5]=23,c.radiusSquared=c.cosineSquared=0;const d=o[i],f=o[i+1],h=o[i+2];if(u!==2&&u!==3||!(p>0)||!Number.isFinite(p+d+f+h))return;const g=t[0]*d+t[4]*f+t[8]*h+t[12],m=t[1]*d+t[5]*f+t[9]*h+t[13],C=-(t[2]*d+t[6]*f+t[10]*h+t[14]),L=Math.abs(d)+Math.abs(f)+Math.abs(h)+Math.abs(g)+Math.abs(m)+Math.abs(C),E=1e-5*(1+p+L),S=p+E;c.x=g,c.y=m,c.depth=C,c.radiusSquared=S*S,c.padding=E;const x=u===3&&sceneClusterSpotOffsets(a,t,o,i,p,E,c),w=C-(x?a[4]:S),M=C+(x?a[5]:S),s=Math.max(r.near,w),l=Math.min(r.far,M);if(l<s){n[0]=-1;return}if(n[4]=sceneClusterSlice(s,r),n[5]=sceneClusterSlice(l,r),r.orthographic||x||w>r.near){const y=(g-(x?a[0]:S))*e[0],_=(g+(x?a[1]:S))*e[0],R=(m-(x?a[2]:S))*e[5],z=(m+(x?a[3]:S))*e[5],N=r.orthographic?y+e[12]:y/(y<0?s:l)-e[8],P=r.orthographic?_+e[12]:_/(_>0?s:l)-e[8],U=r.orthographic?R+e[13]:R/(R<0?s:l)-e[9],b=r.orthographic?z+e[13]:z/(z>0?s:l)-e[9],v=r.tile,F=Math.floor(((N*.5+.5)*r.width-2)/v),k=Math.floor(((P*.5+.5)*r.width+2)/v),A=Math.floor(((.5-b*.5)*r.height-2)/v),q=Math.floor(((.5-U*.5)*r.height+2)/v);if(k<0||F>=r.columns||q<0||A>=r.rows){n[0]=-1;return}n[0]=Math.max(0,F),n[1]=Math.min(r.columns-1,k),n[2]=Math.max(0,A),n[3]=Math.min(r.rows-1,q)}}function sceneClusterDepth(n,r){return n.orthographic?n.near+r/n.scale:n.near*2**(r/n.scale)}function sceneClusterSlab(n,r,t,e,o,i){const a=t.orthographic?1:o,c=t.orthographic?1:i,u=t.orthographic?-e[12]:e[8],p=t.orthographic?-e[13]:e[9],d=(o+i)*.5,f=(i-o)*.5;for(let h=0;h<t.rows;h++){const g=h*t.tile-2,C=(1-2*(Math.min((h+1)*t.tile,t.height)+2)/t.height+p)/e[5],L=(1-2*g/t.height+p)/e[5],E=Math.min(C*a,C*c),S=Math.max(L*a,L*c),x=(E+S)*.5,w=(S-E)*.5;for(let M=0;M<t.columns;M++){const s=M*t.tile-2,l=Math.min((M+1)*t.tile,t.width)+2,y=(2*s/t.width-1+u)/e[0],_=(2*l/t.width-1+u)/e[0],R=Math.min(y*a,y*c),z=Math.max(_*a,_*c),N=(z-R)*.5;n[r]=(R+z)*.5,n[r+1]=x,n[r+2]=d,n[r+3]=N,n[r+4]=w,n[r+5]=f,n[r+6]=Math.sqrt(N*N+w*w+f*f),r+=SCENE_CLUSTER_VOLUME_FLOATS}}}function sceneClusterVolumes(n,r,t){const e=r.columns*r.rows*SCENE_CLUSTER_VOLUME_FLOATS;for(let o=0;o<24;o++){const i=o===0?r.near:sceneClusterDepth(r,o),a=o+1===24?r.far:sceneClusterDepth(r,o+1),c=Math.max(0,i-1e-4*(1+i)),u=a+1e-4*(1+a);sceneClusterSlab(n,o*e,r,t,c,u)}}function sceneClusterOutsideCone(n,r,t,e,o){const i=t*n.axis[0]+e,a=r+n.padding+n.sine*i,c=Math.max(0,t*t+o-i*i);return a<0||n.cosineSquared*c>a*a}function sceneClusterLocalRow(n,r,t,e,o,i,a){let c=e*SCENE_CLUSTER_VOLUME_FLOATS;const u=i[c+1]-a.y,p=i[c+2]-a.depth,d=Math.max(0,Math.abs(u)-i[c+4]),f=Math.max(0,Math.abs(p)-i[c+5]),h=a.radiusSquared-d*d-f*f;if(h<0)return t;const g=u*a.axis[1]+p*a.axis[2],m=u*u+p*p,C=a.cosineSquared>0;for(let L=e;L<=o;L++,c+=SCENE_CLUSTER_VOLUME_FLOATS){const E=i[c]-a.x,S=Math.max(0,Math.abs(E)-i[c+3]);S*S>h||C&&sceneClusterOutsideCone(a,i[c+6],E,g,m)||(r[t++]=L,n[L]++)}return t}function sceneClusterGlobalRow(n,r,t,e,o){for(let i=e;i<=o;i++)r[t++]=i,n[i]++;return t}function sceneClusterCount(n,r,t,e,o,i,a){if(e[0]<0)return t;const c=o.columns,u=c*o.rows,p=a.radiusSquared>0;for(let d=e[4];d<=e[5];d++)for(let f=e[2];f<=e[3];f++){const h=d*u+f*c,g=h+e[0],m=h+e[1];if(t=p?sceneClusterLocalRow(n,r,t,g,m,i,a):sceneClusterGlobalRow(n,r,t,g,m),t>262144)return t}return t}function sceneClusterFill(n,r,t,e,o){let i=0;for(let a=0;a<o;a++)for(;i<e[a];i++)r[n[t[i]]++]=a}function sceneClusterSame(n,r,t){for(let e=0;e<t;e++)if(n[e]!==r[e])return!1;return!0}function sceneClusterLayout(n,r,t,e){const o=Math.fround(t.near),i=Math.fround(t.far);if(!(o>0&&i>o)||!Number.isFinite(i)||!(e[0]>0&&e[5]>0)||e[11]!==0&&e[11]!==-1)return null;const a=Math.max(32,Math.ceil(Math.max(n,r)/16)),c=Math.ceil(n/a),u=Math.ceil(r/a),p=c*u*24,d=e[11]===0,f=Math.fround(24/(d?i-o:Math.log2(i/o)));return{width:n,height:r,tile:a,columns:c,rows:u,cells:p,near:o,far:i,scale:f,orthographic:d}}function createSceneClusteredLights(n){if(n!==16||!SCENE_CLUSTER_LITTLE_ENDIAN)return()=>({reason:"grid-layout"});let r={reason:"empty"},t=new Uint32Array(0),e=new Uint32Array(0),o=new Uint32Array(0),i=new Float64Array(0),a=new Uint16Array(0),c=new Uint16Array(e.buffer);const u=new Int32Array(6),p=new Float64Array(6),d={x:0,y:0,depth:0,radiusSquared:0,padding:0,axis:new Float64Array(3),cosineSquared:0,sine:0};let f=new Float32Array(0),h=new Float32Array(16),g=new Float32Array(16),m="",C="";return function(E,S,x,w,M,s,l,y){const _=sceneClusterLayout(E,S,x,M);if(!_)return{reason:"camera"};if(l<16)return{reason:"light-count"};if(l>2**16)return{reason:"light-index-limit"};const{near:R,far:z,columns:N,rows:P,cells:U,tile:b,scale:v,orthographic:F}=_,k=E+":"+S+":"+R+":"+z,A=k+":"+l+":"+y,q=k===C&&sceneClusterSame(M,g,16);if(A===m&&q&&sceneClusterSame(w,h,16)&&sceneClusterSame(s,f,l*y))return r;const O=performance.now();m=A,h.set(w),f.length<l*y&&(f=new Float32Array(l*y)),f.set(s.subarray(0,l*y)),q||(i.length<U*SCENE_CLUSTER_VOLUME_FLOATS&&(i=new Float64Array(U*SCENE_CLUSTER_VOLUME_FLOATS)),sceneClusterVolumes(i,_,M),C=k,g.set(M)),t.length<U&&(t=new Uint32Array(U)),o.length<l&&(o=new Uint32Array(l));const X=Math.min(U*l,262144)+N;a.length<X&&(a=new Uint16Array(X)),t.fill(0,0,U);let I=0;for(let T=0;T<l&&(sceneClusterExtent(u,_,w,M,s,T*y,p,d),I=o[T]=sceneClusterCount(t,a,I,u,_,i,d),!(I>262144));T++);if(I>262144||I>U*l*.75)return r={reason:I>262144?"reference-budget":"dense",buildMS:performance.now()-O};let G=2*(8+U+1),B=0;const D=Math.ceil((G+I)/2);e.length<D&&(e=new Uint32Array(2**Math.ceil(Math.log2(D))),c=new Uint16Array(e.buffer)),e.set([N,P,b,F?1:0,24]);const Y=new Float32Array(e.buffer,20,2);Y[0]=R,Y[1]=v;for(let T=0;T<U;T++){const H=t[T];B=Math.max(B,H),e[8+T]=G,t[T]=G,G+=H}return e[8+U]=G,sceneClusterFill(t,c,a,o,l),G&1&&(c[G]=0),r={reason:"",data:e,words:D,cells:U,references:I,max:B,buildMS:performance.now()-O}}}window.__gosx_scene3d_clustered_lights_api={indexBits:16,create:createSceneClusteredLights};const SCENE_ELIO_CLUSTER_GRID_WGSL=`struct GridParams {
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
`,SCENE_CLUSTER_GPU_LIGHTS=256,SCENE_CLUSTER_GPU_FALLBACK_WORDS=SCENE_CLUSTER_GPU_LIGHTS/2,SCENE_CLUSTER_GPU_PARAMS=160;function writeSceneClusterGPUConfig(n,r,t,e,o,i){const a=new Float32Array(SCENE_CLUSTER_GPU_PARAMS/4),c=new Uint32Array(a.buffer);a.set([o[0],o[5],e.orthographic?-o[12]:o[8],e.orthographic?-o[13]:o[9]]),c.set([e.width,e.height,e.tile,e.columns,e.rows,e.orthographic?1:0,e.cells,i],4);for(let p=0;p<=24;p++)a[12+p]=p===24?e.far:sceneClusterDepth(e,p);const u=new Uint32Array(8);return u.set([e.columns,e.rows,e.tile,e.orthographic?1:0,24,0,0,i]),new Float32Array(u.buffer).set([e.near,e.scale],5),n.queue.writeBuffer(r,0,a),n.queue.writeBuffer(t,0,u),a.byteLength+u.byteLength}function createSceneElioClusterGrid(n,r,t){const e=n.createShaderModule({label:"gosx-elio-cluster-grid",code:SCENE_ELIO_CLUSTER_GRID_WGSL}),o=n.createBindGroupLayout({entries:["uniform","read-only-storage","storage","storage","uniform"].map((s,l)=>({binding:l,visibility:GPUShaderStage.COMPUTE,buffer:{type:s}}))}),i=n.createPipelineLayout({bindGroupLayouts:[o]}),a=["prepareLights","buildGrid"].map(s=>r(n,"compute",{label:"gosx-elio-cluster-grid-"+s,layout:i,compute:{module:e,entryPoint:s}})),c=new Float32Array(16),u=new Float32Array(16),p=s=>{s&&(n.queue?.onSubmittedWorkDone?n.queue.onSubmittedWorkDone().then(()=>{try{s.destroy()}catch{}},()=>{try{s.destroy()}catch{}}):s.destroy())};n.lost?.then?.(()=>{w=!0,h=f=d=g=m=C=x=null},()=>{});let d,f,h,g,m,C,L="",E=-1,S=0,x,w=!1;function M(s){if(w||s.count<16||s.count>SCENE_CLUSTER_GPU_LIGHTS||a.some(b=>t.get(b)?.ready!==!0))return null;const l=sceneClusterLayout(s.width,s.height,s.camera,s.projection);if(!l||!l.cells||!Number.isFinite(l.scale))return null;const y=s.count>128?64:32,_=(8+SCENE_CLUSTER_GPU_FALLBACK_WORDS+l.cells*(1+y))*4;if(_>n.limits.maxStorageBufferBindingSize||_/2>2**20)return null;const R=l.width+":"+l.height+":"+l.near+":"+l.far+":"+y,z=R===L&&sceneClusterSame(s.projection,c,16),N=m===s.lights&&C===s.frame;if(z&&N&&E===s.lightRevision&&S===s.count&&sceneClusterSame(s.view,u,16))return x;const P=performance.now();if(d||(d=n.createBuffer({label:"gosx-elio-cluster-params",size:SCENE_CLUSTER_GPU_PARAMS,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})),f||(f=n.createBuffer({label:"gosx-elio-cluster-view-lights",size:SCENE_CLUSTER_GPU_LIGHTS*64,usage:GPUBufferUsage.STORAGE})),!h||h.size<_){const b=n.createBuffer({label:"gosx-elio-cluster-grid",size:_,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC});p(h),h=b,g=null}(!g||!N)&&(g=n.createBindGroup({layout:o,entries:[d,s.lights,f,h,s.frame].map((b,v)=>({binding:v,resource:{buffer:b}}))}),m=s.lights,C=s.frame);const U=z?0:writeSceneClusterGPUConfig(n,d,h,l,s.projection,y);for(let b=0;b<2;b++){const v=b===0,F=s.timestamps(v?"cluster-begin":"cluster-end"),k=v?"gosx-elio-cluster-prepare":"gosx-elio-cluster-build",A=s.encoder.beginComputePass(F?{label:k,timestampWrites:F}:{label:k});A.setPipeline(t.get(a[b]).pipeline||a[b]),A.setBindGroup(0,g),A.dispatchWorkgroups(Math.ceil(v?s.count/64:l.cells/32)),A.end()}return L=R,c.set(s.projection),u.set(s.view),E=s.lightRevision,S=s.count,x={builder:"elio",reason:"",buffer:h,cells:l.cells,words:_/4,buildMS:performance.now()-P,inputBytes:U}}return{build:M,dispose(){w=!0,h?.destroy(),f?.destroy(),d?.destroy(),h=f=d=g=m=C=x=null}}}window.__gosx_scene3d_clustered_lights_api.createGPU=createSceneElioClusterGrid;
