// Generated with elio emit wgsl kernels/cluster-grid.elio.
const SCENE_ELIO_CLUSTER_GRID_WGSL = `struct GridParams {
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
`;
