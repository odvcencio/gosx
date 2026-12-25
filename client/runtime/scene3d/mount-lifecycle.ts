// mount-lifecycle.ts — mount preparation, fallback ownership, and frame clock.

// Inline scenes avoid promise suspension and copied records. Referenced geometry
// resolves while mount state is still private; a failed fetch leaves live state alone.
function sceneResolveMountGeometry(props: any, commands: any[] | null): Promise<{props: any, commands: any[] | null}> | null {
  const assets = window.__gosx_scene3d_assets;
  const scene = props.scene || props;
  // Objects and instanced meshes both carry a verticesURL when
  // Props.GeometryAssets took their vertex data out of the page.
  const lists = ["objects", "instancedMeshes"].filter((key) => (scene[key] || []).some((entry: any) => entry?.verticesURL && !entry.vertices));
  const needsCommands = commands?.some((command: any) => command?.data?.props?.verticesURL && !command.data.props.vertices);
  if (!assets || (!lists.length && !needsCommands)) return null;
  return (async () => {
    const patch: any = {};
    for (const key of lists) patch[key] = await assets.resolveObjects(scene[key]);
    if (lists.length) props = props.scene ? { ...props, scene: { ...props.scene, ...patch } } : { ...props, ...patch };
    if (needsCommands) commands = await assets.resolveCommands(commands);
    return { props, commands };
  })();
}

// What the parts of a mount in their own files read while it runs.
interface SceneMountHost {
  mount: any;
  props: any;
  sceneState: any;
  canvas(): any;
  viewport(): any;
  bundle(): any;
  disposed(): boolean;
  emit(name: string, detail: any): void;
  scheduleRender(reason: string): void;
}

// The name of a mount's data attribute.
function sceneAttr(name: string): string {
  return "data-gosx-scene3d-" + name;
}

function sceneFrameNowMS(value?: unknown) {
  const now = value == null ? NaN : Number(value);
  if (Number.isFinite(now) && now >= 0) return now;
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}

// Advance the capped animation clock by whole target intervals. The display
// can present only on rAF ticks, so a non-divisor rate alternates tick counts.
// Missed intervals are discarded in one step; there is no catch-up draw loop.
// The tolerance matches the existing gate and absorbs sub-ms rAF jitter.
function sceneAnimationFrameGate(now = 0, previous = 0, interval = 0, previousInterval = 0, pacedHook = false) {
  var elapsed = now - previous;
  if (!Number.isFinite(now) || !(interval > 0) || !(previous > 0) ||
      interval !== previousInterval || elapsed < 0 || elapsed > interval * 4) {
    return { shouldRender: true, atMS: Number.isFinite(now) ? now : 0 };
  }
  if (elapsed < interval - 0.75) return { shouldRender: false, atMS: previous };
  // A live engine hook can lose a display tick while a pose is applied.
  // A 40 ms display gap plus the previous fractional tick can span three
  // 60 Hz intervals. Preserve phase through those short gaps. Submit at
  // most once per display callback and reset after sustained stalls.
  if (pacedHook && elapsed < interval * 4 - 0.75) {
    return { shouldRender: true, atMS: previous + interval };
  }
  return { shouldRender: true, atMS: previous + Math.floor((elapsed + 0.75) / interval) * interval };
}

// Keep original authored nodes distinct from a pending renderer's generated
// canvas/labels. A replacement can claim the holder before the old asynchronous
// mount disposes; only its current owner may restore the original subtree.
function sceneRetainFallback(mount: any, owner: any = {}) {
  let holder = mount.__gosxScene3DFallback;
  if (!holder) {
    const nodes = Array.from(mount.childNodes || []);
    let element = null;
    if (nodes.some((node: any) => node.nodeType === 1 || String(node.textContent || "").trim())) {
      element = document.createElement("div");
      element.setAttribute("data-gosx-scene3d-fallback", "");
      for (const node of nodes) element.appendChild(node as Node);
    }
    holder = mount.__gosxScene3DFallback = { element, owner };
  }
  holder.owner = owner;
  const element = holder.element;
  if (element) element.hidden = true;
  return {
    element,
    show() { if (holder.owner === owner && element) element.hidden = false; },
    hide() { if (holder.owner === owner && element) element.hidden = true; },
    restore() {
      if (holder.owner !== owner || mount.__gosxScene3DFallback !== holder) return;
      if (element?.parentNode === mount) {
        while (element.firstChild) mount.insertBefore(element.firstChild, element);
        mount.removeChild(element);
      }
      delete mount.__gosxScene3DFallback;
    },
  };
}

// A software rasterizer can block the browser for seconds after GL submission,
// outside the JS render timer. Give input, network and layout a short turn
// before another such submission. Do not accumulate missed animation ticks.
function sceneSoftwareFrameBackpressure() {
  let submitted = -1, resume = -1;
  return {
    submit(now = 0) { submitted = now; resume = -1; },
    reset() { submitted = resume = -1; },
    defer(now = 0) {
      if (submitted >= 0) {
        const gap = now - submitted;
        submitted = -1;
        // A multi-second present can leave keyboard, WebSocket and layout
        // callbacks waiting in separate turns. Allow all three to drain.
        if (gap > 200) resume = now + Math.min(800, gap * 0.2);
      }
      return now < resume;
    }
  };
}
