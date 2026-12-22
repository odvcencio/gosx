// Water rules both backends share: what floats, where it is, which values are cut to a limit, and the sky cube's faces.
(function() {
  const warned = new Set<string>();
  function warn(message: string) {
    if (warned.has(message)) return;
    warned.add(message);
    console.warn("[gosx] " + message);
  }
  const word = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
  // The WaterSystem fields the renderers cut to a range. A field that is left out, or 0, is in range.
  const LIMITS = {
    resolution: [16, 512], surfaceResolution: [2, 512], causticsResolution: [64, 2048], objectTextureResolution: [64, 2048],
    objectShadowResolution: [64, 2048], seedDrops: [0, 64], waveSpeed: [0, 2], damping: [0, 1], dropStrength: [-1, 1],
    dropRadius: [0.0001, 0.5], normalScale: [0, 16],
  };
  const WORDS = {
    poolShape: ["", "box", "rounded box", "rounded", "roundbox"],
    objectTextureResolutionMode: ["", "fixed", "viewport", "auto", "upstream"],
  };
  const checked = new WeakSet<object>();
  function check(entry: any) {
    if (!entry || checked.has(entry)) return;
    checked.add(entry);
    const who = "water " + (entry.id || "system") + ": ";
    for (const key in LIMITS) {
      const [lo, hi] = (LIMITS as any)[key], value = entry[key];
      if (value && (value < lo || value > hi)) warn(who + key + " " + value + " is outside " + lo + " to " + hi + " and was cut to it");
    }
    for (const key in WORDS) {
      if (!(WORDS as any)[key].includes(word(entry[key]))) warn(who + "unknown " + key + " " + JSON.stringify(entry[key]));
    }
    const kind = word(entry.objectKind);
    if (kind && kind !== "none" && kind !== "no_object" && !shape(kind)) warn(who + "unknown objectKind " + JSON.stringify(entry.objectKind));
    if (entry.objectDisplacementSpheres?.length > 32) warn(who + "only the first 32 objectDisplacementSpheres are used");
  }
  // 1 sphere, 2 cube, 3 a volume of spheres drawn by a mesh; 0 for a name that says no shape.
  function shape(value: string) {
    if (/sphere|ball/.test(value)) return 1;
    if (/cube|box/.test(value)) return 2;
    return /compound|mesh|torus|duck/.test(value) ? 3 : 0;
  }
  function objectKind(entry: any) {
    const kind = word(entry?.objectKind), name = kind || word(entry?.activeObject);
    if (!name || name === "none" || name === "no_object") return 0;
    return shape(kind) || shape(word(entry.activeObject)) || (entry.objectDisplacementSpheres?.length ? 3 : 1);
  }
  // The IDs that may name the floating mesh, best first.
  function objectIDs(entry: any): string[] {
    const own = entry?.objectID || entry?.objectId;
    if (own) return [own];
    const name = String(entry?.activeObject || "").trim(), value = word(name) || word(entry?.objectKind);
    if (!value || value === "none" || value === "no_object") return [];
    const stock = /sphere/.test(value) ? "float-sphere" : /cube|box/.test(value) ? "float-cube" : /torus/.test(value) ? "float-torus" : /duck|mesh/.test(value) ? "float-duck" : "";
    return [name, stock].filter(Boolean);
  }
  const meshID = (object: any) => String(object?.id || object?.nodeId || object?.sourceId || object?.ownerId || object?.modelId || object?.name || "");
  const matches = (object: any, id: string) => {
    const own = meshID(object);
    return own === id || [":", "/", "#", "-prim"].some(mark => own.startsWith(id + mark));
  };
  function meshes(objects: any, entry: any): any[] {
    const usable = (Array.isArray(objects) ? objects : []).filter((o: any) => o && Number.isFinite(o.vertexOffset) && o.vertexCount > 0);
    for (const id of objectIDs(entry)) {
      const found = usable.filter((o: any) => matches(o, id));
      if (found.length) return found;
    }
    return [];
  }
  // Drift and bob move the object around its authored centre.
  function objectCenter(entry: any, seconds: number) {
    const n = (key: string) => Number(entry?.[key]) || 0;
    const speed = n("objectBobSpeed");
    return {
      x: n("objectX") + Math.sin(seconds * 0.73) * n("objectDriftX"),
      y: n("objectY") + Math.sin(seconds * (speed > 0 ? speed : 1)) * n("objectBobAmplitude") + Math.sin(seconds * 0.41) * n("objectDriftY"),
      z: n("objectZ") + Math.cos(seconds * 0.67) * n("objectDriftZ"),
    };
  }
  // The direction from the scene toward the camera that the view matrix holds.
  const towardCamera = (view: any) => [view[2], view[6], view[10]];
  // localPoint takes a world position into the frame of a Group's matrix; with w = 0 it takes a direction.
  function localPoint(matrix: any, p: any, w = 1): number[] {
    const [a, b, c, , d, e, f, , g, h, i] = matrix;
    const x = p[0] - w * matrix[12], y = p[1] - w * matrix[13], z = p[2] - w * matrix[14];
    const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
    const det = a * A + b * B + c * C || 1;
    return [
      (A * x + B * y + C * z) / det,
      ((c * h - b * i) * x + (a * i - c * g) * y + (b * g - a * h) * z) / det,
      ((b * f - c * e) * x + (c * d - a * f) * y + (a * e - b * d) * z) / det,
    ];
  }
  // A cube map is one .ktx2 file, a folder of faces, or a URL with {face}. -Y falls back to +Y, which older sets lack.
  function cubeFaces(value: unknown): { url: string, fallback?: string }[] | null {
    let base = typeof value === "string" ? value.trim() : "";
    if (!base) return null;
    if (!base.includes("{face}")) base += (base.endsWith("/") ? "" : "/") + "{face}.jpg";
    return ["xpos", "xneg", "ypos", "yneg", "zpos", "zneg"].map(face => (
      { url: base.replace("{face}", face), fallback: face === "yneg" ? base.replace("{face}", "ypos") : undefined }));
  }
  const isKTX2 = (value: unknown) => typeof value === "string" && /\.ktx2(?:[?#]|$)/i.test(value.trim());
  window.__gosx_scene3d_water_common = { warn, check, objectKind, objectIDs, meshID, matches, meshes, objectCenter, towardCamera, localPoint, cubeFaces, isKTX2 };
})();
