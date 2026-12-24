// Work a WebGL2 frame does once, however many views it draws, and the sizes a
// view needs. It ships beside webgl.ts in the WebGL chunk.

// The CPU particle systems behind computeParticles. release frees the GL
// buffers of a system's points entry.
function createSceneWebGLComputePoints(release: (entry: any) => void) {
  const systems: Map<string, any> = new Map(), lastTime: any = null;
  const state = { systems, lastTime, release,
    dispose() {
      for (const record of state.systems.values()) sceneWebGLDisposeComputeRecord(state, record);
      state.systems.clear();
      state.lastTime = null;
    },
  };
  return state;
}

function sceneWebGLDisposeComputeRecord(state: any, record: any) {
  record?.system?.dispose?.();
  if (record?.pointsEntry) { state.release(record.pointsEntry); record.pointsEntry = null; }
}

function sceneWebGLSyncComputeParticles(state: any, entries: any) {
  var activeIds = new Set();
  var records = [];
  var sourceEntries = Array.isArray(entries) ? entries : [];
  for (var i = 0; i < sourceEntries.length; i++) {
    var entry = sourceEntries[i];
    if (!entry || typeof entry !== "object") continue;
    var id = typeof entry.id === "string" && entry.id ? entry.id : ("scene-particles-" + i);
    var signature = sceneComputeSystemSignature(entry);
    activeIds.add(id);
    var record = state.systems.get(id);
    if (!record || record.signature !== signature) {
      sceneWebGLDisposeComputeRecord(state, record);
      record = {
        signature: signature,
        system: createSceneParticleSystem(null, entry),
        sourceEntry: entry,
        colorBuffer: null,
      };
      state.systems.set(id, record);
    } else if (record.system) {
      record.system.entry = entry;
      record.sourceEntry = entry;
    }
    if (record && record.system) {
      records.push(record);
    }
  }
  for (const [id, record] of state.systems.entries()) {
    if (!activeIds.has(id)) {
      sceneWebGLDisposeComputeRecord(state, record);
      state.systems.delete(id);
    }
  }
  return records;
}

function sceneWebGLComputePointsEntries(state: any, entries: any, timeSeconds: any) {
  var currentTime = Number.isFinite(timeSeconds) ? timeSeconds : 0;
  var deltaTime = (state.lastTime as any) == null
    ? 0
    : Math.max(0, Math.min(0.1, currentTime - (state.lastTime as any)));
  state.lastTime = currentTime;
  var records = sceneWebGLSyncComputeParticles(state, entries);
  var pointsEntries = [];
  for (var i = 0; i < records.length; i++) {
    var record = records[i];
    var system = record.system;
    if (!system) continue;
    system.update(deltaTime, currentTime);
    if (!record.colorBuffer || record.colorBuffer.length !== system.count * 4) {
      record.colorBuffer = new Float32Array(system.count * 4);
    }
    for (var pi = 0; pi < system.count; pi++) {
      var rgbBase = pi * 3;
      var rgbaBase = pi * 4;
      record.colorBuffer[rgbaBase] = system.colors[rgbBase];
      record.colorBuffer[rgbaBase + 1] = system.colors[rgbBase + 1];
      record.colorBuffer[rgbaBase + 2] = system.colors[rgbBase + 2];
      record.colorBuffer[rgbaBase + 3] = system.opacities[pi];
    }
    pointsEntries.push(sceneWebGLComputePointsEntry(record, i));
  }
  return pointsEntries;
}

// The synthetic points entry that draws one particle system.
function sceneWebGLComputePointsEntry(record: any, i: number) {
  var system = record.system;
  var material = system.entry && system.entry.material && typeof system.entry.material === "object"
    ? system.entry.material
    : {};
  var emitter = system.entry && system.entry.emitter && typeof system.entry.emitter === "object"
    ? system.entry.emitter
    : {};
  // Reuse the same synthetic entry object across frames. The
  // dynamic VBO helper keys its persistent GL buffers off entry
  // identity (_vboPos / _vboSizes / _vboColors on this object),
  // so rebuilding a fresh object each frame would allocate a new
  // buffer every tick and leak GPU memory. The record persists
  // in the renderer's systems for the lifetime of the system;
  // stashing the entry on it gives us a stable handle.
  if (!record.pointsEntry) {
    record.pointsEntry = { _dynamic: true };
  }
  var computeEntry = record.pointsEntry;
  var sourceEntry = record.sourceEntry && typeof record.sourceEntry === "object"
    ? record.sourceEntry
    : (system.entry && typeof system.entry === "object" ? system.entry : {});
  computeEntry.id = sourceEntry.id ? sourceEntry.id : ("scene-compute-points-" + i);
  computeEntry.count = system.count;
  computeEntry.color = typeof material.color === "string" ? material.color : "#ffffff";
  computeEntry.style = material.style;
  computeEntry.size = sceneNumber(material.size, 1);
  computeEntry.opacity = 1;
  computeEntry.blendMode = material.blendMode;
  computeEntry.attenuation = !!material.attenuation;
  // Screen-space floor/cap for the synthetic points entry. Attenuation
  // sweeps a sprite's projected size as particles move, and a sprite
  // that dips under a pixel winks frame to frame; the floor is what
  // stops that scintillation without giving up the depth cue.
  computeEntry.minPixelSize = sceneNumber(material.minPixelSize, 0);
  computeEntry.maxPixelSize = sceneNumber(material.maxPixelSize, 0);
  computeEntry.softDistance = sceneNumber(material.softDistance, 0);
  computeEntry.customVertex = typeof sourceEntry.renderVertex === "string" ? sourceEntry.renderVertex : "";
  computeEntry.customFragment = typeof sourceEntry.renderFragment === "string" ? sourceEntry.renderFragment : ""; computeEntry.specularFragment = sourceEntry.renderSpecularFragment;
  computeEntry.customUniforms = sourceEntry.renderUniforms && typeof sourceEntry.renderUniforms === "object"
    ? sourceEntry.renderUniforms
    : null;
  computeEntry.renderShaderLayout = sourceEntry.renderShaderLayout && typeof sourceEntry.renderShaderLayout === "object"
    ? sourceEntry.renderShaderLayout
    : null;
  Object.assign(computeEntry, {_computeParticlesSynthetic: true, parentMatrix: sourceEntry.parentMatrix || null});
  // Model-matrix transform from the emitter: position, rotation, spin.
  // Particles are stored in LOCAL space so the renderer's model matrix
  // applies position + rotation + time-based spin uniformly.
  for (const k of ["x", "y", "z", "rotationX", "rotationY", "rotationZ", "spinX", "spinY", "spinZ"]) {
    computeEntry[k] = sceneNumber(emitter[k], 0);
  }
  computeEntry._cachedPos = system.positions;
  computeEntry._cachedSizes = system.sizes;
  computeEntry._cachedColors = record.colorBuffer;
  return computeEntry;
}

// Screen-width ribbons are authored in CSS pixels of the page's canvas. An eye
// has no CSS size, so this is the height to size them by: a ribbon then spans the
// same angle in the headset as it did on the page. fov is the page camera's.
function sceneViewsRibbonHeight(cssHeight: number, fov: number, projectionMatrix: ArrayLike<number>): number {
  return cssHeight / (Math.tan(fov * Math.PI / 360) * Math.abs(projectionMatrix[5]!));
}

// The first view of a frame runs the ocean simulation; later views draw its
// result. It renders into its own targets, which a view's scissor must not clip.
function sceneViewsSimulateOnce(resources: any, gl: any, reuse: any, run: () => any) {
  if (reuse) return resources.frameFFT || null;
  const clipped = gl.isEnabled(gl.SCISSOR_TEST);
  if (clipped) gl.disable(gl.SCISSOR_TEST);
  const result = run();
  if (clipped) gl.enable(gl.SCISSOR_TEST);
  return (resources.frameFFT = result);
}

// Views draw into the caller's target: give the context back as it was.
function sceneViewsKeepTarget(gl: any, draw: () => any) {
  const framebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  const box = gl.getParameter(gl.VIEWPORT), scissorBox = gl.getParameter(gl.SCISSOR_BOX);
  const scissorEnabled = gl.isEnabled(gl.SCISSOR_TEST);
  try {
    return draw();
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    if (box) gl.viewport(box[0], box[1], box[2], box[3]);
    if (scissorBox) gl.scissor(scissorBox[0], scissorBox[1], scissorBox[2], scissorBox[3]);
    if (scissorEnabled) gl.enable(gl.SCISSOR_TEST); else gl.disable(gl.SCISSOR_TEST);
  }
}

// Draws once per view, or once when there are none.
function sceneViewsEach(views: any[] | null, draw: (viewIndex: number) => void) {
  const count = views ? views.length : 1;
  for (let viewIndex = 0; viewIndex < count; viewIndex++) draw(viewIndex);
}

// The render target of one view.
function sceneViewsTarget(view: any, eye: any, viewIndex: number) {
  const rect = view.viewport;
  return { framebuffer: view.target, x: rect.x, y: rect.y, width: rect.width, height: rect.height, linear: false, eye, viewIndex };
}

// Points the frame's matrices and camera at one view, and returns its target.
function sceneViewsBeginEye(view: any, viewIndex: number, near: number, far: number, viewMatrix: Float32Array, projMatrix: Float32Array, cam: any) {
  const eye = sceneViewsEye(view, near, far);
  viewMatrix.set(view.viewMatrix);
  projMatrix.set(view.projectionMatrix);
  cam.x = eye.camera.x; cam.y = eye.camera.y; cam.z = eye.camera.z;
  cam.rotationX = eye.camera.rotationX; cam.rotationY = eye.camera.rotationY; cam.rotationZ = eye.camera.rotationZ;
  return sceneViewsTarget(view, eye, viewIndex);
}

// The rectangle a frame draws into. A view owns only its rectangle of a shared target:
// clears and wide points stay inside it.
function sceneViewsSetRect(gl: any, target: any, width: number, height: number) {
  gl.viewport(target.x || 0, target.y || 0, width, height);
  if (target.eye) { gl.enable(gl.SCISSOR_TEST); gl.scissor(target.x, target.y, width, height); }
}

// Sky, clouds and the line programs take a camera, not matrices: they draw the
// view's symmetric camera into its wider viewport.
function sceneViewsSymmetric(gl: any, target: any, width: number, height: number, draw: () => void) {
  const eye = target.eye;
  if (eye) gl.viewport(eye.viewport.x, eye.viewport.y, eye.viewport.width, eye.viewport.height);
  draw();
  if (eye) gl.viewport(target.x, target.y, width, height);
}

// What a multi-view frame cannot draw per eye, published for the capability report.
function sceneViewsPublishDropped(canvas: any, dropped: string[]) {
  const value = dropped.join(",");
  if (value === (canvas._gosxViewsDropped || "")) return;
  canvas._gosxViewsDropped = value;
  if (value) canvas.parentNode?.setAttribute?.("data-gosx-scene3d-views-dropped", value);
  else canvas.parentNode?.removeAttribute?.("data-gosx-scene3d-views-dropped");
}

// Post passes and screen captures read one full-canvas target, and soft
// particles sample its depth, so no view can run them. Returns the post effects
// that remain: none.
function sceneViewsKeepPost(canvas: any, bundle: any, postEffects: any[], screenTransmission: boolean): any[] {
  const dropped: string[] = [];
  if (postEffects.length) dropped.push("postfx");
  if (screenTransmission) dropped.push("screen-transmission");
  if (bundle.environment?.ocean?.reflections) dropped.push("reflections");
  if (bundle.computeParticles?.length) dropped.push("soft-particles");
  sceneViewsPublishDropped(canvas, dropped);
  return [];
}

// The ribbon height of a frame that is not sized by the displayed canvas.
function sceneViewsRibbonFallback(canvas: any, eye: any, renderHeight: number, pageFov: number, projectionMatrix: ArrayLike<number>): number {
  return eye ? sceneViewsRibbonHeight(canvas.clientHeight || eye.viewport.height, pageFov, projectionMatrix) : renderHeight;
}

// A later view of the same frame must not step anything again.
function sceneViewsRepeatMeta(frameMeta: any, viewIndex: number) {
  return viewIndex ? Object.assign({}, frameMeta, { sceneViewRepeat: true }) : frameMeta;
}

// The camera and matrices water draws with.
function sceneViewsWaterCamera(frameMeta: any, target: any, bundle: any, aspect: number) {
  if (target.eye) {
    const view = frameMeta.views[target.viewIndex];
    return { camera: target.eye.camera, view: view.viewMatrix, proj: view.projectionMatrix };
  }
  const camera = bundle && bundle.camera;
  return { camera, view: scenePBRViewMatrix(camera), proj: scenePBRProjectionMatrixForCamera(camera, aspect) };
}

// Water steps its simulation for the first view; the others only draw.
function sceneViewsWaterClock(target: any, clock: any, nowMS: number, active: boolean, paused: boolean, options: any) {
  if (target.eye && target.viewIndex > 0) return { ticks: 0, substeps: 0, tickSeq: clock.tickSeq || 0 };
  return sceneWaterAdvanceRendererClock(clock, nowMS, active, paused, options);
}

// Whether a pass has any instanced mesh to draw.
function sceneWebGLAnyInstanced(meshes: any[], materials: any[], renderPass: any, overlayOnly: any): boolean {
  return meshes.some((m: any) => m.transforms && !m.viewCulled && sceneInstancedPassMatches(m, materials[sceneNumber(m.materialIndex, 0)] || null, renderPass, overlayOnly));
}

// Sky, then clouds, drawn with one camera. Publishes the sky's state.
function sceneWebGLDrawSky(gl: any, skyResources: any, sky: any) {
  const { canvas, textureCache, placeholder, environment, meta: frameMeta, view, target, camera, aspect, linear } = sky;
  const lens = target.eye || { camera, aspect };
  let skyState = "none";
  if (environment && environment.sky && (frameMeta?.compositeOverWater !== true)) {
    if (!skyResources.renderer) skyResources.renderer = createSceneSkyWebGLRenderer(gl, textureCache, placeholder);
    skyState = skyResources.renderer ? skyResources.renderer.draw({ environment, view, camera: lens.camera, aspect: lens.aspect, linear }) : "unavailable";
  }
  sceneCloudWebGLDraw(skyResources, gl, { environment, meta: frameMeta, view, camera: lens.camera, aspect: lens.aspect, linear, timeSeconds: performance.now() / 1000 });
  if (canvas.parentNode && canvas.parentNode.getAttribute("data-gosx-scene3d-sky") !== skyState) canvas.parentNode.setAttribute("data-gosx-scene3d-sky", skyState);
}

// The line and surface programs, drawn from a view's camera when there is one.
function sceneViewsDrawLines(gl: any, target: any, width: number, height: number, bundle: any, resources: any) {
  const eye = target.eye;
  sceneViewsSymmetric(gl, target, width, height, () => renderSceneWebGLWorldBundle(gl, eye ? Object.assign(bundle, { camera: eye.camera }) : bundle,
    eye ? Object.assign({}, target, { width: eye.viewport.width, height: eye.viewport.height }) : target, resources, { meshObjects: false }));
}
