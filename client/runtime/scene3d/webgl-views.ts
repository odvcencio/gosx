// Multi-view camera math (frameMeta.views), shared by the WebGL2 renderer and
// the WebXR session chunk.
//
// A view is {viewMatrix, projectionMatrix, viewport: {x,y,width,height},
// target}. Matrices are column-major. The renderer draws once per view and runs
// everything else once per frame, so it needs one camera that sees what every
// view sees (culling, shadow cascades, sorting), and a plain camera per view for
// the passes that take a camera instead of matrices (sky, clouds, lines).

function sceneViewsFromMeta(frameMeta: any): any[] | null {
  const views = frameMeta && frameMeta.views;
  if (!Array.isArray(views)) return null;
  const usable = views.filter(function(view: any) {
    return view && view.viewMatrix && view.viewMatrix.length >= 16 && view.projectionMatrix && view.projectionMatrix.length >= 16 &&
      view.viewport && view.viewport.width > 0 && view.viewport.height > 0;
  });
  return usable.length ? usable : null;
}

// The pose a view matrix looks from: position, and the rotation as the three
// scene camera angles (world rotation = Rz * Ry * Rx).
function sceneViewsPose(viewMatrix: any) {
  const v = viewMatrix;
  // The inverse of a rigid transform: transpose the rotation, rotate back the translation.
  const world = [
    v[0], v[4], v[8], 0,
    v[1], v[5], v[9], 0,
    v[2], v[6], v[10], 0,
    -(v[0] * v[12] + v[1] * v[13] + v[2] * v[14]),
    -(v[4] * v[12] + v[5] * v[13] + v[6] * v[14]),
    -(v[8] * v[12] + v[9] * v[13] + v[10] * v[14]), 1,
  ];
  return {
    world,
    x: world[12], y: world[13], z: world[14],
    rotationX: Math.atan2(world[6], world[10]),
    rotationY: Math.asin(Math.max(-1, Math.min(1, -world[2]))),
    rotationZ: Math.atan2(world[1], world[0]),
  };
}

// sceneViewsEye describes one view as a symmetric camera. A headset frustum is
// off-center; drawing the symmetric camera into the returned, wider viewport
// (and scissoring to the view's own) reproduces it exactly.
function sceneViewsEye(view: any, near: number, far: number) {
  const p = view.projectionMatrix, rect = view.viewport;
  const offsetX = p[8] || 0, offsetY = p[9] || 0;
  const tanH = (1 + Math.abs(offsetX)) / p[0], tanV = (1 + Math.abs(offsetY)) / p[5];
  const width = rect.width * (1 + Math.abs(offsetX)), height = rect.height * (1 + Math.abs(offsetY));
  const pose = sceneViewsPose(view.viewMatrix);
  return {
    camera: {
      kind: "perspective", x: pose.x, y: pose.y, z: pose.z,
      rotationX: pose.rotationX, rotationY: pose.rotationY, rotationZ: pose.rotationZ,
      fov: 2 * Math.atan(tanV) * 180 / Math.PI, aspect: tanH / tanV, near, far,
    },
    aspect: tanH / tanV,
    rect,
    viewport: {
      x: Math.round(rect.x + rect.width * (1 - offsetX) / 2 - width / 2),
      y: Math.round(rect.y + rect.height * (1 - offsetY) / 2 - height / 2),
      width: Math.round(width), height: Math.round(height),
    },
  };
}

// sceneViewsCullCamera is one perspective camera whose frustum holds every
// view's frustum. It faces the way the first view faces and stands far enough
// back to hold each eye.
function sceneViewsCullCamera(views: any[], base?: any) {
  const near = Math.max(0.001, Number(base && base.near) || 0.05);
  const far = Math.max(near + 1, Number(base && base.far) || 1000);
  const poses = views.map(function(view: any) { return sceneViewsPose(view.viewMatrix); });
  const r = poses[0]!.world;
  const center = [0, 0, 0];
  for (const pose of poses) { center[0]! += pose.x / poses.length; center[1]! += pose.y / poses.length; center[2]! += pose.z / poses.length; }
  // A world direction in the first view's axes.
  const local = function(x: number, y: number, z: number) {
    return [r[0]! * x + r[1]! * y + r[2]! * z, r[4]! * x + r[5]! * y + r[6]! * z, r[8]! * x + r[9]! * y + r[10]! * z];
  };
  const limit = Math.tan(85 * Math.PI / 180);
  let tanH = 0, tanV = 0;
  for (let i = 0; i < views.length; i++) {
    const p = views[i].projectionMatrix, w = poses[i]!.world;
    for (let corner = 0; corner < 4; corner++) {
      const x = ((corner & 1 ? 1 : -1) + (p[8] || 0)) / p[0];
      const y = ((corner & 2 ? 1 : -1) + (p[9] || 0)) / p[5];
      const d = local(w[0]! * x + w[4]! * y - w[8]!, w[1]! * x + w[5]! * y - w[9]!, w[2]! * x + w[6]! * y - w[10]!);
      const forward = -d[2]!;
      tanH = Math.max(tanH, forward > 1e-6 ? Math.min(limit, Math.abs(d[0]!) / forward) : limit);
      tanV = Math.max(tanV, forward > 1e-6 ? Math.min(limit, Math.abs(d[1]!) / forward) : limit);
    }
  }
  let back = 0;
  for (const pose of poses) {
    const q = local(pose.x - center[0]!, pose.y - center[1]!, pose.z - center[2]!);
    back = Math.max(back, q[2]! + Math.abs(q[0]!) / tanH, q[2]! + Math.abs(q[1]!) / tanV);
  }
  const first = poses[0]!;
  return {
    kind: "perspective",
    // Local +Z is behind the camera.
    x: center[0]! + r[8]! * back, y: center[1]! + r[9]! * back, z: center[2]! + r[10]! * back,
    rotationX: first.rotationX, rotationY: first.rotationY, rotationZ: first.rotationZ,
    fov: 2 * Math.atan(tanV) * 180 / Math.PI, aspect: tanH / tanV, near, far: far + back,
  };
}

(globalThis as any).__gosx_scene3d_views = { cullCamera: sceneViewsCullCamera, eye: sceneViewsEye, pose: sceneViewsPose };
