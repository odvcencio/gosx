import { Scene3DSplatController, type SplatCameraState, type SplatNodeSnapshot } from './splat-runtime.ts';
import { parentedCamera, warnSplatOnce } from './splat-settings.ts';
import { buildSharedTetCageMeshData, ElasticTetCageSolver, deformGaussiansByTetCageCPU, pickTetCageRay, type GaussianTetCage } from './splat-deform.ts';

export interface SplatMountBridgeOptions {
  device?: any;
  gl?: any;
  canvas?: any;
  format?: string;
  depthFormat?: string;
  fetchFn?: typeof fetch;
  controller?: Scene3DSplatController;
  ownerKey?: any;
  sceneId?: string;
  onReady?: () => void;
}

interface DeformState {
  cage: GaussianTetCage;
  solver: ElasticTetCageSolver;
  node: SplatNodeSnapshot;
  /** The cloud the cage was built on; a rebuilt cloud needs a new cage. */
  cloud: unknown;
}

interface Mount {
  key: string;
  controller: Scene3DSplatController;
  disposed: boolean;
  deform: Map<string, DeformState>;
  onReady?: () => void;
  lastCamera?: SplatCameraState;
  lastSyncSignature?: string;
  /** Sources set by setSource, which stand until the scene names another file. */
  overrides: Map<string, { was: string; src: string; upAxis?: SplatNodeSnapshot['upAxis'] }>;
  element?: any;
  watched: Set<string>;
  lost?: Set<string>;
}

const mounts = new Map<string, Mount>();
const mountsByOwner = new WeakMap<object, Mount>();

function resolveKey(opts: any): string {
  const fromOpts = String(
    opts?.sceneId ??
    opts?.canvas?.parentNode?.id ??
    opts?.canvas?.id ??
    (typeof opts?.ownerKey === 'string' ? opts.ownerKey : '') ??
    ''
  ).trim();
  return fromOpts;
}

function getMount(optsOrKey: any): Mount | undefined {
  if (typeof optsOrKey === 'string') return mounts.get(optsOrKey);
  if (optsOrKey?.owner && typeof optsOrKey.owner === 'object' && mountsByOwner.has(optsOrKey.owner)) {
    return mountsByOwner.get(optsOrKey.owner);
  }
  const key = resolveKey(optsOrKey);
  if (key && mounts.has(key)) return mounts.get(key);
  if (optsOrKey && typeof optsOrKey === 'object' && mountsByOwner.has(optsOrKey)) {
    return mountsByOwner.get(optsOrKey);
  }
  return undefined;
}

function registerMount(mount: Mount, opts: any): void {
  if (mount.key) mounts.set(mount.key, mount);
  if (opts?.owner && typeof opts.owner === 'object') mountsByOwner.set(opts.owner, mount);
  if (opts?.gl && typeof opts.gl === 'object') mountsByOwner.set(opts.gl, mount);
  if (opts?.device && typeof opts.device === 'object') mountsByOwner.set(opts.device, mount);
  if (opts?.ownerKey && typeof opts.ownerKey === 'object') mountsByOwner.set(opts.ownerKey, mount);
}

function normalizeCamera(opts: any): SplatCameraState {
  if (opts?.view && opts?.proj) {
    return {
      viewMatrix: opts.view,
      projMatrix: opts.proj,
      viewProjMatrix: opts.viewProj,
      viewport: [Number(opts.width) || 1, Number(opts.height) || 1],
      focal: opts.focal,
    };
  }
  return opts?.camera ?? {
    viewMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    projMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    viewport: [Number(opts?.width) || 1, Number(opts?.height) || 1],
  };
}

function extractSplats(bundle: any): SplatNodeSnapshot[] {
  const candidates = bundle?.splats?.length ? bundle.splats : bundle?.nodes ?? [];
  return Array.isArray(candidates)
    ? candidates
        .filter((node: any) => node && (node.kind === 'splat' || bundle?.splats === candidates))
        .map((node: any, index: number) => ({
          ...node,
          ...node.splat,
          id: String(node.id ?? `splat-${index}`),
          src: String(node.splat?.src ?? node.src ?? node.source ?? ''),
        }))
        .filter((node: SplatNodeSnapshot) => !!node.src)
    : [];
}

function entries(mount: Mount) {
  return mount.controller.getVisibleEntries();
}

function applyDeformation(mount: Mount, state: DeformState) {
  const output = deformGaussiansByTetCageCPU(state.cage, state.solver.positions);
  const entry = mount.controller.getActiveEntry(state.node.id);
  if (!entry?.cloud || !entry.pass) return;
  entry.cloud.positions.set(output.positions);
  entry.cloud.quats.set(output.rotations);
  entry.cloud.scales.set(output.scales);
  entry.pass.updateCloud?.(entry.cloud);
}

// The scene's splats with the sources that setSource replaced.
function sourced(mount: Mount, splats: SplatNodeSnapshot[]): SplatNodeSnapshot[] {
  return splats.map(splat => {
    const over = mount.overrides.get(splat.id);
    if (!over || splat.src !== over.was) return splat;
    return { ...splat, src: over.src, stream: undefined, ...(over.upAxis ? { upAxis: over.upAxis } : {}) };
  });
}

// Matrices move each frame without rebuilding anything, so they are not compared.
function signature(splats: SplatNodeSnapshot[]): string {
  return JSON.stringify(splats, (key, value) => key === 'parentWorld' ? undefined : value);
}

function removePoster(mount: Mount, id: string): void {
  const attr = 'data-gosx-scene3d-splat-poster';
  for (const poster of mount.element?.querySelectorAll?.(`[${attr}]`) || []) {
    if (poster.getAttribute(attr) === id) poster.remove();
  }
}

// The bundle gives a splat its parent's matrix. A parent that loads late, as a
// model does, is only reported when it is still missing afterwards.
function followParents(mount: Mount, splats: SplatNodeSnapshot[]): void {
  mount.controller.setParents?.(splats);
  const lost = splats.filter((s: any) => (s.parentNode || s.transform?.parentNode) && !s.parentWorld);
  mount.lost = new Set(lost.map(s => s.id));
  for (const splat of lost as any[]) {
    if (mount.watched.has(splat.id)) continue;
    mount.watched.add(splat.id);
    setTimeout(() => {
      if (!mount.disposed && mount.lost?.has(splat.id)) {
        warnSplatOnce(`splat ${splat.id}: no retained group, model or mesh is named ${splat.parentNode || splat.transform.parentNode}`);
      }
    }, 5000);
  }
}

function updateDeforms(mount: Mount) {
  for (const [id, state] of mount.deform) {
    const entry = mount.controller.getActiveEntry(id);
    if (!entry || (entry.cloud && entry.cloud !== state.cloud)) mount.deform.delete(id);
  }
  for (const entry of entries(mount)) {
    if (!entry.cloud || !entry.node.deformable?.enabled || mount.deform.has(entry.node.id)) continue;
    const resolution = Math.min(Math.max(entry.node.deformable.gridRes ?? 5, 3), 8);
    const cage = buildSharedTetCageMeshData(entry.cloud, resolution).cage;
    mount.deform.set(entry.node.id, {
      cage,
      solver: new ElasticTetCageSolver(cage, {
        youngsModulus: entry.node.deformable.youngsModulus,
        poissonRatio: entry.node.deformable.poissonRatio,
        density: entry.node.deformable.density,
        floorY: entry.node.deformable.floorY,
      }),
      node: entry.node,
      cloud: entry.cloud,
    });
  }
}

function stepMountDeforms(mount: Mount, dtSeconds: number) {
  updateDeforms(mount);
  const dt = Math.max(1 / 240, Math.min(0.05, Number(dtSeconds) || (1 / 60)));
  for (const state of mount.deform.values()) {
    if (state.solver.isAnimating()) {
      state.solver.step(dt);
      applyDeformation(mount, state);
    }
  }
}

function ensureMountForBundle(opts: any, isWebGPU: boolean): Mount | undefined {
  const splats = extractSplats(opts?.bundle);
  let mount = getMount(opts);
  if (!mount) {
    if (!splats.length) return undefined;
    const key = resolveKey(opts) || `splat-${mounts.size + 1}`;
    const bridge = createSplatMountBridge({
      device: isWebGPU ? opts.device : undefined,
      gl: isWebGPU ? undefined : opts.owner,
      canvas: opts.canvas,
      format: opts.format,
      depthFormat: opts.depthFormat ?? 'depth24plus',
      ownerKey: key,
      sceneId: key,
      onReady: opts.onReady,
    });
    mount = mounts.get((bridge as any).ownerKey)!;
  }
  registerMount(mount, opts);
  if (opts?.onReady) mount.onReady = opts.onReady;
  const ctxChanged = mount.controller.setBackendContext({
    device: isWebGPU ? opts.device : undefined,
    gl: isWebGPU ? undefined : opts.owner,
    format: opts.format,
    depthFormat: opts.depthFormat ?? 'depth24plus',
  });
  followParents(mount, splats);
  const sig = signature(splats);
  if (sig !== mount.lastSyncSignature) {
    mount.lastSyncSignature = sig;
    mount.controller.syncFromSceneIR(sourced(mount, splats), () => {
      updateDeforms(mount!);
      mount!.onReady?.();
    });
  } else if (ctxChanged) {
    mount.controller.preloadVisible(() => {
      updateDeforms(mount!);
      mount!.onReady?.();
    });
  }
  return mount;
}

function findState(sceneId: string, splatId?: string): { mount: Mount; state: DeformState } | undefined {
  const mount = mounts.get(sceneId) ?? mounts.values().next().value;
  if (!mount) return undefined;
  updateDeforms(mount);
  const state = splatId ? mount.deform.get(splatId) : mount.deform.values().next().value;
  return state ? { mount, state } : undefined;
}

function poke(sceneId: string, splatId?: string, opts: any = {}) {
  const found = findState(sceneId, splatId);
  if (!found) return false;
  const { mount, state } = found;
  const p = opts.point ?? [state.cage.scene.center[0], state.cage.scene.center[1], state.cage.scene.center[2]];
  const dir = opts.impulse ?? [0, -2, -4];
  state.solver.impulse(p, dir, opts.radius ?? Math.max(0.1, state.cage.scene.radius * 0.4));
  mount.onReady?.();
  return true;
}

function unprojectPoint(inverseViewProjection: number[][], x: number, y: number, z: number): [number, number, number] | undefined {
  const clip = [x, y, z, 1];
  const point = inverseViewProjection.map((row) => row.reduce((sum, value, index) => sum + value * clip[index]!, 0));
  const w = point[3]!;
  if (!Number.isFinite(w) || Math.abs(w) < 1e-12) return undefined;
  return [point[0]! / w, point[1]! / w, point[2]! / w];
}

function unprojectRay(camera: SplatCameraState, x: number, y: number): { origin: [number, number, number]; direction: [number, number, number] } | undefined {
  const view = camera.viewMatrix;
  const projection = camera.projMatrix;
  const viewProjection = camera.viewProjMatrix;
  if (!view || !projection) return undefined;
  const matrix = viewProjection?.length === 16
    ? Array.from(viewProjection)
    : Array.from({ length: 16 }, (_, index) => {
        const row = index % 4, column = Math.floor(index / 4);
        return [0, 1, 2, 3].reduce((sum, k) => sum + Number(projection[k * 4 + row]) * Number(view[column * 4 + k]), 0);
      });
  const augmented = Array.from({ length: 4 }, (_, row) => [
    ...Array.from({ length: 4 }, (_, column) => Number(matrix[column * 4 + row])),
    ...Array.from({ length: 4 }, (_, column) => row === column ? 1 : 0),
  ]);
  for (let column = 0; column < 4; column++) {
    let pivot = column;
    for (let row = column + 1; row < 4; row++) {
      if (Math.abs(augmented[row]![column]!) > Math.abs(augmented[pivot]![column]!)) pivot = row;
    }
    const divisor = augmented[pivot]![column]!;
    if (!Number.isFinite(divisor) || Math.abs(divisor) < 1e-12) return undefined;
    [augmented[column], augmented[pivot]] = [augmented[pivot]!, augmented[column]!];
    for (let c = 0; c < 8; c++) augmented[column]![c] = augmented[column]![c]! / divisor;
    for (let row = 0; row < 4; row++) {
      if (row === column) continue;
      const factor = augmented[row]![column]!;
      for (let c = 0; c < 8; c++) augmented[row]![c] = augmented[row]![c]! - factor * augmented[column]![c]!;
    }
  }
  const inverse = augmented.map((row) => row.slice(4));
  const near = unprojectPoint(inverse, x, y, -1);
  const far = unprojectPoint(inverse, x, y, 1);
  if (!near || !far) return undefined;
  const direction = [far[0] - near[0], far[1] - near[1], far[2] - near[2]];
  const length = Math.hypot(...direction);
  if (!Number.isFinite(length) || length < 1e-12) return undefined;
  return { origin: near, direction: direction.map((value) => value / length) as [number, number, number] };
}

const api = {
  sync(ownerKeyOrOpts: any, bundle?: any, opts: any = {}) {
    const merged = typeof ownerKeyOrOpts === 'object' && !bundle ? ownerKeyOrOpts : { ...opts, ownerKey: ownerKeyOrOpts, bundle };
    const splats = extractSplats(merged.bundle);
    let mount = getMount(merged);
    if (!mount) {
      if (!splats.length) return;
      const key = resolveKey(merged) || String(ownerKeyOrOpts || `splat-${mounts.size + 1}`);
      createSplatMountBridge({ ...merged, ownerKey: key, sceneId: key });
      mount = mounts.get(key)!;
    }
    registerMount(mount, merged);
    if (merged.onReady) mount.onReady = merged.onReady;
    mount.controller.setBackendContext({
      device: merged.device,
      gl: merged.gl,
      format: merged.format,
      depthFormat: merged.depthFormat ?? 'depth24plus',
    });
    followParents(mount, splats);
    const sig = signature(splats);
    const done = () => {
      updateDeforms(mount!);
      mount!.onReady?.();
    };
    if (sig !== mount.lastSyncSignature) {
      mount.lastSyncSignature = sig;
      mount.controller.syncFromSceneIR(sourced(mount, splats), done);
    } else if (!mount.controller.ready) {
      // Once every splat is built, a frame needs no other frame after it.
      mount.controller.preloadVisible(done);
    }
    if (mount.controller.backendKind === 'none') {
      void mount.controller.initRenderer().then(() => mount!.controller.preloadVisible(done));
    }
  },
  prepareWebGPU(encoder: any, opts: any = {}) {
    if (!opts?.bundle?.splats?.length && !opts?.bundle?.nodes?.some((n: any) => n.kind === 'splat')) return;
    const mount = ensureMountForBundle(opts, true);
    if (!mount) return;
    const cam = normalizeCamera(opts);
    mount.lastCamera = cam;
    // A second eye draws the frame the first one stepped.
    if (!opts.frameMeta?.sceneViewRepeat) stepMountDeforms(mount, opts.frameMeta?.dt ?? opts.dt);
    mount.controller.prepareWebGPUSync(encoder, cam, opts);
  },
  drawWebGPU(pass: any, opts: any = {}) {
    if (opts?.bundle && !opts.bundle.splats?.length && !opts.bundle.nodes?.some((n: any) => n.kind === 'splat')) return;
    const mount = getMount(opts);
    if (!mount) return;
    const cam = mount.lastCamera ?? normalizeCamera(opts);
    mount.controller.drawWebGPUSync(pass, cam, opts);
  },
  drawWebGL(gl: any, opts: any = {}) {
    if (!opts?.bundle?.splats?.length && !opts?.bundle?.nodes?.some((n: any) => n.kind === 'splat')) return;
    const mount = ensureMountForBundle({ ...opts, owner: gl }, false);
    if (!mount) return;
    const cam = normalizeCamera(opts);
    mount.lastCamera = cam;
    // A second eye draws the frame the first one stepped.
    if (!opts.frameMeta?.sceneViewRepeat) stepMountDeforms(mount, opts.frameMeta?.dt ?? opts.dt);
    mount.controller.drawWebGLSync(gl, cam);
    if (opts.program && gl?.useProgram) gl.useProgram(opts.program);
  },
  syncMount(mountEl: any, canvasEl: any, rendererObj: any, bundle: any, onReady: () => void) {
    const key = mountEl?.id || canvasEl?.id || '';
    api.sync(key, bundle, { ownerKey: key, renderer: rendererObj || canvasEl, sceneId: key, canvas: canvasEl, gl: rendererObj?.gl, device: rendererObj?.device, onReady });
    const mount = mounts.get(key);
    if (mount) mount.element = mountEl;
    // A splat removed or hidden before it is drawn leaves no picture behind. A
    // scene that has lost every splat may have no mount to remember it.
    const poster = mountEl?.querySelector?.('[data-gosx-scene3d-splat-poster]');
    const id = poster?.getAttribute('data-gosx-scene3d-splat-poster');
    if (poster && !extractSplats(bundle).some(s => s.id === id && s.visible !== false)) poster.remove();
  },
  /**
   * Applies one scene command to the splat list of the scene state. The next
   * frame carries the new list to the renderer.
   */
  command(state: any, verb: 'create' | 'remove' | 'transform' | 'patch', id: string, data: any = {}) {
    const list: any[] = state.splats ?? [];
    if (verb === 'remove') state.splats = list.filter(s => s.id !== id);
    else if (verb === 'create') {
      const props = data.props ?? data;
      const splat = props.splat ? { ...props.splat, id, transform: { ...props.transform } } : { transform: {}, ...props, id };
      state.splats = [...list.filter(s => s.id !== id), splat];
    } else {
      state.splats = list.map(splat => {
        if (splat.id !== id) return splat;
        if (verb === 'transform') return { ...splat, transform: { ...splat.transform, ...data } };
        // A patch holds every setting, so a setting it leaves out is unset.
        const placed = Object.entries(splat).filter(([key]) => /^(id|transform|parentNode|[xyz]|rotation[XYZ]|scale[XYZ])$/.test(key));
        return { ...Object.fromEntries(placed), ...data };
      });
    }
  },
  dispose(ownerOrKey: any) {
    const mount = getMount(ownerOrKey);
    if (!mount) return;
    mount.disposed = true;
    mount.controller.dispose();
    if (mount.key) mounts.delete(mount.key);
    if (ownerOrKey && typeof ownerOrKey === 'object') mountsByOwner.delete(ownerOrKey);
  },
  isAnimating(sceneId: string) {
    const mount = mounts.get(sceneId) ?? mounts.values().next().value;
    if (!mount) return false;
    updateDeforms(mount);
    return [...mount.deform.values()].some((state) => state.solver.isAnimating());
  },
  handleCanvasClick(sceneId: string, event: any, canvas: any) {
    const found = findState(sceneId);
    if (!found) return false;
    const rect = canvas?.getBoundingClientRect?.();
    const x = (((event?.clientX ?? 0) - (rect?.left ?? 0)) / (rect?.width || 1)) * 2 - 1;
    const y = 1 - (((event?.clientY ?? 0) - (rect?.top ?? 0)) / (rect?.height || 1)) * 2;
    const state = found.state;
    const parent = found.mount.controller.parentOf?.(state.node.id);
    let camera = found.mount.lastCamera;
    if (camera && parent) {
      const seen = parentedCamera({ view: Array.from(camera.viewMatrix), viewProj: Array.from(camera.viewProjMatrix ?? []), focal: [0, 0], viewport: [0, 0] }, parent);
      camera = { ...camera, viewMatrix: seen.view, viewProjMatrix: camera.viewProjMatrix && seen.viewProj };
    }
    const ray = camera && unprojectRay(camera, x, y);
    const hit = pickTetCageRay(state.cage, state.solver.positions, ray?.origin ?? [x, y, 10], ray?.direction ?? [0, 0, -1]);
    return poke(sceneId, state.node.id, {
      point: hit.hit ? hit.hitPoint : state.cage.scene.center,
      impulse: [0, -2, -3],
    });
  },
  poke,
  bounceFloor(sceneId: string, splatId?: string) {
    const found = findState(sceneId, splatId);
    if (!found) return false;
    found.state.solver.bounce();
    found.mount.onReady?.();
    return true;
  },
  setYoungsModulus(sceneId: string, splatIdOrVal: number | string, maybeVal?: number) {
    const found = findState(sceneId, typeof splatIdOrVal === 'string' ? splatIdOrVal : undefined);
    if (!found) return false;
    found.state.solver.youngsModulus = typeof splatIdOrVal === 'number'
      ? splatIdOrVal
      : (maybeVal ?? found.state.solver.youngsModulus);
    return true;
  },
  reset(sceneId: string, splatId?: string) {
    const mount = mounts.get(sceneId) ?? mounts.values().next().value;
    if (!mount) return false;
    updateDeforms(mount);
    const states = splatId
      ? ([mount.deform.get(splatId)].filter(Boolean) as DeformState[])
      : [...mount.deform.values()];
    for (const state of states) {
      state.solver.reset();
      applyDeformation(mount, state);
    }
    mount.onReady?.();
    return states.length > 0;
  },
  setSource(sceneId: string, splatId: string, src: string, upAxis?: SplatNodeSnapshot['upAxis']) {
    const mount = mounts.get(sceneId) ?? mounts.values().next().value;
    const entry = mount?.controller.getActiveEntry(splatId) ?? mount?.controller.getVisibleEntries()[0];
    if (!mount || !entry) return false;
    const was = mount.overrides.get(entry.node.id)?.was ?? entry.node.src;
    mount.overrides.set(entry.node.id, { was, src, upAxis });
    mount.deform.delete(entry.node.id);
    const nextNode: SplatNodeSnapshot = { ...entry.node, src, stream: undefined, ...(upAxis ? { upAxis } : {}) };
    mount.controller.upsertNode(nextNode);
    const splats = mount.controller.getVisibleEntries().map((e: any) => e.node);
    mount.controller.syncFromSceneIR(splats, () => {
      updateDeforms(mount);
      mount.onReady?.();
    });
    return true;
  },
  getStatus(sceneId: string) {
    const mount = mounts.get(sceneId) ?? mounts.values().next().value;
    if (!mount) {
      return {
        backend: 'none', cachedAssets: 0, activeNodes: 0, totalSplats: 0,
        lastRenderMS: 0, animating: false, youngsModulus: 0, cageVertices: 0, cageTets: 0, src: '',
      };
    }
    updateDeforms(mount);
    const base = mount.controller.stats();
    const states = [...mount.deform.values()];
    const active = mount.controller.getVisibleEntries();
    return {
      ...base,
      streams: active.flatMap((entry: { node: { id: string } }) => {
        const info = mount.controller.streamStats(entry.node.id);
        return info ? [{ id: entry.node.id, ...info }] : [];
      }),
      animating: states.some((s) => s.solver.isAnimating()),
      youngsModulus: states[0]?.solver.youngsModulus ?? 0,
      cageVertices: states.reduce((n, s) => n + s.cage.vertices.length / 3, 0),
      cageTets: states.reduce((n, s) => n + s.cage.indices.length / 4, 0),
      src: active[0]?.node.src ?? '',
    };
  },
};

/** Per-mount owner for scene IR discovery, shared context and splat resource teardown. */
export function createSplatMountBridge(options: SplatMountBridgeOptions = {}) {
  const controller = options.controller ?? new Scene3DSplatController({
    device: options.device,
    gl: options.gl,
    canvas: options.canvas,
    format: options.format,
    depthFormat: options.depthFormat ?? 'depth24plus',
    fetchFn: options.fetchFn,
  });
  let initialized: Promise<unknown> | null = null;
  let disposed = false;
  const ownerKey = String(options.sceneId ?? (typeof options.ownerKey === 'string' ? options.ownerKey : '') ?? `mount-${Math.random().toString(36).slice(2)}`) || `mount-${Math.random().toString(36).slice(2)}`;
  const mount: Mount = { key: ownerKey, controller, disposed: false, deform: new Map(), onReady: options.onReady, overrides: new Map(), watched: new Set() };
  controller.onDrawn = id => removePoster(mount, id);
  registerMount(mount, options);
  const init = () => (initialized ??= controller.initRenderer());
  const sync = (bundle: any) => {
    if (disposed) return;
    const splats = extractSplats(bundle);
    mount.lastSyncSignature = signature(splats);
    const onDone = () => {
      updateDeforms(mount);
      mount.onReady?.();
    };
    controller.syncFromSceneIR(splats, onDone);
    void init().then(() => controller.syncFromSceneIR(splats, onDone));
  };
  const bridge = {
    controller,
    sync,
    attachSharedPass(pass: any) { if (!disposed) controller.attachSharedPass(pass); },
    render(camera: SplatCameraState, encoderOrPass?: any) {
      if (disposed) return Promise.resolve();
      return init().then(() => controller.render(camera, encoderOrPass));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      mount.disposed = true;
      controller.dispose();
      mounts.delete(ownerKey);
    },
  };
  Object.defineProperty(bridge, 'ownerKey', { value: ownerKey });
  return bridge;
}

const root = globalThis as any;
if (root.window) root.window.__gosx_scene3d_splat_api = api;
else if (typeof window !== 'undefined') (window as any).__gosx_scene3d_splat_api = api;
bindSplatControlScopes();
export { api as gosxScene3DSplatAPI };
export type SplatMountBridge = ReturnType<typeof createSplatMountBridge>;
export default api;
export { pickTetCageRay };

function bindSplatControlScopes() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const g = window as any;
  if (g.__gosxSplatControlsBound) return;
  g.__gosxSplatControlsBound = true;
  const kpa = (v: any) => `${(Number(v) / 1000).toFixed(1)} kPa`;
  const scopeOf = (el?: Element | null) => el?.closest?.('[data-gosx-scene3d-control-scope]') || document.querySelector?.('[data-gosx-scene3d-control-scope]:has([data-splat-status],[data-poke-splat],[data-bounce-floor],[data-reset-splat],[data-youngs-modulus],[data-splat-generate])') || document.querySelector?.('.splat-lab') || null;
  const sceneIdOf = (scope: Element | null) => scope?.querySelector?.('[data-gosx-engine="GoSXScene3D"],[data-gosx-scene3d-splat-url]')?.id || scope?.querySelector?.('canvas')?.id || 'splat-lab-scene';
  const activeIdOf = (scope: Element | null) => (scope as HTMLElement | null)?.dataset?.activeSplat || 'chair';
  const setJobStatus = (scope: Element | null, msg: string, isErr = false) => {
    const el = scope?.querySelector?.('[data-splat-job-status]') as HTMLElement | null;
    if (el) { el.textContent = msg; el.dataset.error = isErr ? 'true' : 'false'; }
  };
  const applyGenerated = (scope: Element | null, plyUrl: string, prompt: string) => {
    const nextId = prompt.toLowerCase().includes('lego') ? 'lego' : 'chair';
    api.setSource(sceneIdOf(scope), activeIdOf(scope), plyUrl || '/assets/chair.ply', 'z');
    if (scope && (scope as HTMLElement).dataset) {
      (scope as HTMLElement).dataset.activeSplat = nextId;
      const title = scope.querySelector('[data-splat-title]');
      if (title) title.textContent = prompt;
      scope.querySelectorAll<HTMLElement>('[data-poke-splat]').forEach((b) => { b.dataset.pokeSplat = nextId; });
      scope.querySelectorAll<HTMLElement>('[data-reset-splat]').forEach((b) => { b.dataset.resetSplat = nextId; });
    }
    refreshAll();
  };
  const refreshScope = (scope: Element | null) => {
    if (!scope) return;
    const status = api.getStatus(sceneIdOf(scope));
    const backend = scope.querySelector('[data-splat-backend]'), count = scope.querySelector('[data-splat-count]'), cage = scope.querySelector('[data-splat-cage]'), badge = scope.querySelector('[data-splat-status]');
    if (status) {
      const total = Number(status.totalSplats || 0), verts = status.cageVertices, tets = status.cageTets;
      if (backend) backend.textContent = status.backend || 'Scene3D';
      if (count) count.textContent = total > 0 ? total.toLocaleString() : 'Loading…';
      if (cage) cage.textContent = !verts && !tets ? 'Grid 5 · awaiting runtime' : `${verts ?? '—'} vertices · ${tets ?? '—'} tets`;
      if (badge) badge.textContent = `${status.backend || 'Scene3D'} · ${total ? total.toLocaleString() : 'loading'} splats · cage ${verts ?? '—'}v/${tets ?? '—'}t`;
    }
    const slider = scope.querySelector('[data-youngs-modulus]') as HTMLInputElement | null, readout = scope.querySelector('[data-youngs-readout]') as HTMLOutputElement | null;
    if (readout && slider) readout.value = kpa(slider.value);
  };
  const refreshAll = () => document.querySelectorAll?.('[data-gosx-scene3d-control-scope]')?.forEach((s) => {
    if (s.querySelector('[data-splat-status],[data-poke-splat],[data-splat-count]')) refreshScope(s);
  });
  document.addEventListener?.('click', (event: any) => {
    const target = event?.target as Element | null;
    const scope = scopeOf(target);
    if (!scope) return;
    const sid = sceneIdOf(scope), aid = activeIdOf(scope);
    const pokeBtn = target?.closest?.('[data-poke-splat]') as HTMLElement | null;
    const bounceBtn = target?.closest?.('[data-bounce-floor]') as HTMLElement | null;
    const resetBtn = target?.closest?.('[data-reset-splat]') as HTMLElement | null;
    if (pokeBtn) api.poke(sid, pokeBtn.dataset.pokeSplat || aid);
    if (bounceBtn) api.bounceFloor(sid, aid);
    if (resetBtn) api.reset(sid, resetBtn.dataset.resetSplat || aid);
  });
  document.addEventListener?.('input', (event: any) => {
    const slider = (event?.target as Element | null)?.closest?.('[data-youngs-modulus]') as HTMLInputElement | null;
    const scope = scopeOf(slider);
    if (!slider || !scope) return;
    const val = Number(slider.value), readout = scope.querySelector('[data-youngs-readout]') as HTMLOutputElement | null;
    if (readout) readout.value = kpa(val);
    api.setYoungsModulus(sceneIdOf(scope), activeIdOf(scope), val);
  });
  document.addEventListener?.('submit', async (event: any) => {
    const form = (event?.target as Element | null)?.closest?.('[data-splat-generate]') as HTMLFormElement | null;
    if (!form) return;
    const scope = scopeOf(form), prompt = String(new FormData(form).get('prompt') || '').trim();
    if (!prompt) return;
    event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
    const btn = form.querySelector('button[type=submit]') as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    setJobStatus(scope, 'Submitting generation request…');
    try {
      const action = form.getAttribute('action') || '/demos/splat-lab/jobs';
      const resp = await fetch(action, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
      if (!resp.ok) throw new Error((await resp.text()).trim() || `Request failed (${resp.status})`);
      const job = await resp.json();
      if (job.status === 'ready' && job.plyUrl) { applyGenerated(scope, job.plyUrl, prompt); setJobStatus(scope, 'Local splat ready · updated Scene3D'); return; }
      if (!job.jobId) throw new Error('The server did not return a job ID');
      setJobStatus(scope, `Generation queued (${job.jobId}) · checking job status…`);
      for (let i = 0; i < 180; i++) {
        await new Promise((r) => setTimeout(r, 600));
        const r = await fetch(`${action}/${encodeURIComponent(job.jobId)}`, { headers: { accept: 'application/json' } });
        if (!r.ok) throw new Error(`Job status unavailable (${r.status})`);
        const j = await r.json();
        if (j.status === 'failed') throw new Error(j.error || 'PLY generation failed');
        if (j.status === 'ready') { applyGenerated(scope, j.plyUrl || '/assets/chair.ply', prompt); setJobStatus(scope, 'PLY ready · splat source updated'); return; }
        setJobStatus(scope, `Generation ${j.status}…`);
      }
      throw new Error('Generation timed out while waiting for a PLY');
    } catch (err: any) {
      setJobStatus(scope, err?.message || 'Generation request failed', true);
    } finally { if (btn) btn.disabled = false; }
  }, true);
  refreshAll();
  window.setInterval?.(refreshAll, 500);
}
