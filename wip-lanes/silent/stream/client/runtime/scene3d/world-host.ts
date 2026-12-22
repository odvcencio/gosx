// Floating origin and world streaming of a mounted scene. The bundle builder
// hands over the scene in world coordinates, in 64-bit numbers, and gets it
// back relative to the floating origin, with the resident world cells added.
// Both renderers draw from that bundle, so neither needs a change of its own.

(function () {
  type Item = Record<string, any>;
  type Vec = [number, number, number];
  interface Host {
    originKey: string;
    origin: any;
    epoch: number;
    views: WeakMap<Item, { view: Item; matrix?: any; transforms?: Float32Array }>;
    streamKey: string;
    stream: any;
    models: string;
  }
  const hosts = new WeakMap<Item, Host>();
  const warned = new Set<string>();
  const modelAsset = /\.(glb|gltf|json)([?#]|$)|^data:(model\/|application\/json)/i;

  function warnOnce(message: string): void {
    if (warned.has(message)) return;
    warned.add(message);
    console.warn("[gosx] " + message);
  }

  function api(): any { return (window as any).__gosx_scene3d_api; }

  // ---- Floating origin ----

  // A record drawn relative to the origin: a copy with a stable identity, so
  // that renderer caches survive, until the origin moves and they must not.
  function shift(host: Host, record: Item, d: Vec, hierarchy: any): Item {
    // A record inside a group is relative to the group, which has moved.
    if (!record || (record.parentNode && hierarchy && hierarchy.has(record.parentNode))) return record;
    let entry = host.views.get(record);
    if (!entry) host.views.set(record, entry = { view: {} });
    const view = Object.assign(entry.view, record);
    if (record.transforms && record.transforms.length >= 16) {
      shiftTransforms(entry, record, d);
    } else if (record.parentMatrix) {
      // The record's own position is relative to this matrix.
      const source = record.parentMatrix;
      const matrix = entry.matrix || (entry.matrix = source.slice());
      for (let i = 0; i < 16; i++) matrix[i] = i >= 12 && i < 15 ? source[i] + d[i - 12] : source[i];
      view.parentMatrix = matrix;
      return view;
    }
    view.x = (record.x || 0) + d[0];
    view.y = (record.y || 0) + d[1];
    view.z = (record.z || 0) + d[2];
    if (record._lodAt) view._lodAt = [record._lodAt[0] + d[0], record._lodAt[1] + d[1], record._lodAt[2] + d[2]];
    return view;
  }

  function shiftTransforms(entry: { view: Item; transforms?: Float32Array }, record: Item, d: Vec): void {
    const source = record.transforms;
    let held = entry.transforms;
    const at = (i: number) => (i % 16 >= 12 && i % 16 < 15 ? Math.fround(source[i] + d[i % 16 - 12]) : Math.fround(source[i]));
    let same = Boolean(held) && held!.length === source.length;
    for (let i = 0; same && i < source.length; i++) same = held![i] === at(i);
    if (!same) {
      held = entry.transforms = new Float32Array(source.length);
      for (let i = 0; i < source.length; i++) held[i] = at(i);
    }
    // Both renderers read _cachedTransforms before transforms.
    entry.view.transforms = entry.view._cachedTransforms = held;
  }

  // Environment features that sit somewhere in the world.
  function shiftEnvironment(environment: Item, d: Vec): Item {
    let out = environment;
    for (const key of Object.keys(environment)) {
      const feature = environment[key];
      const center = feature && typeof feature === "object" ? feature.center : null;
      if (!center || typeof center !== "object") continue;
      if (out === environment) out = Object.assign({}, environment);
      out[key] = Object.assign({}, feature, { center: Array.isArray(center)
        ? center.map((v: number, i: number) => v + d[i])
        : { x: (center.x || 0) + d[0], y: (center.y || 0) + d[1], z: (center.z || 0) + d[2] } });
    }
    return out;
  }

  // ---- World streaming ----

  function redraw(source: string): void { api().notifySceneTextureLoaded(source); }

  function resolveURL(uri: string, base: string): string {
    try { return new URL(uri, base).href; } catch (_error) { return uri; }
  }

  function fetchBytes(url: string): Promise<ArrayBuffer> {
    return fetch(url).then((response) => {
      if (!response.ok) throw new Error(url + " answered " + response.status);
      return response.arrayBuffer();
    });
  }

  // A packed HLOD proxy (assetpipe/hlod, "GHLD"). Its positions are relative to
  // the centre of its cell.
  function decodeProxy(buffer: ArrayBuffer): Item {
    const view = new DataView(buffer);
    if (buffer.byteLength < 28 || view.getUint32(0, true) !== 0x444c4847 || view.getUint32(4, true) !== 1) {
      throw new Error("not an HLOD proxy mesh");
    }
    const count = view.getUint32(8, true), triangles = view.getUint32(12, true), flags = view.getUint32(16, true);
    let offset = 20;
    const floats = (n: number) => {
      const out = new Float32Array(buffer.slice(offset, offset + n * 4));
      offset += n * 4;
      return out;
    };
    const positions = floats(count * 3);
    const normals = flags & 1 ? floats(count * 3) : undefined;
    const uvs = flags & 2 ? floats(count * 2) : undefined;
    const indices = new Uint32Array(buffer.slice(offset, offset + triangles * 12));
    if (positions.length !== count * 3 || indices.length !== triangles * 3) throw new Error("truncated HLOD proxy mesh");
    return { positions, normals, uvs, indices, count };
  }

  function record(id: string, at: Vec, data: Item): Item {
    return api().normalizeSceneObject(Object.assign({ id, x: at[0], y: at[1], z: at[2], static: false }, data), id);
  }

  // The billboards of a far cell: one per object that has an atlas, else one for
  // the cell.
  function impostors(cell: Item, base: string): Item[] {
    const own = cell.objects.filter((o: Item) => o.impostorAtlasUri).map((o: Item) => ({
      id: o.id, atlas: o.impostorAtlasUri, radius: o.radius,
      at: [cell.origin[0] + o.cellOffset[0], cell.origin[1] + o.cellOffset[1], cell.origin[2] + o.cellOffset[2]] as Vec,
    }));
    const list = own.length ? own : cell.impostorAtlasUri
      ? [{ id: "cell", atlas: cell.impostorAtlasUri, radius: cell.radius, at: cell.center as Vec }] : [];
    return list.map((item: Item) => {
      // The atlas layout defaults to assetpipe/impostor's. A URI fragment such
      // as #grid=12&mode=full-sphere names another.
      const url = resolveURL(item.atlas, base), options = new URLSearchParams(new URL(url, base).hash.slice(1));
      const grid = (window as any).__gosx_scene3d_world_stream_api.createOctahedralGrid({
        gridSize: Number(options.get("grid")) || 8, atlasSize: Number(options.get("size")) || 1024,
        paddingTexels: Number(options.get("padding") ?? 2), mode: options.get("mode") || "hemisphere",
        boundingRadius: item.radius > 0 ? item.radius : 1,
      });
      return { id: "world/" + cell.key + "/impostor/" + item.id, at: item.at, texture: url.split("#")[0], grid, view: "", record: null as Item | null };
    });
  }

  // Turns a billboard to the camera and picks the atlas tile seen from there.
  function faceCamera(item: Item, camera: Vec): Item | null {
    const stream = (window as any).__gosx_scene3d_world_stream_api;
    const picked = stream.selectImpostorViews(item.grid, item.at, camera);
    const tile = picked.tileIndices[picked.blendWeights.indexOf(Math.max(...picked.blendWeights))];
    const r = item.grid.boundingRadius, right = picked.billboardRight, up = picked.billboardUp, normal = picked.billboardForward;
    const view = tile + ":" + normal.map((v: number) => v.toFixed(2)).join(",");
    if (view === item.view) return item.record;
    item.view = view;
    const [u, v, width, height] = item.grid.views[tile].uvRect;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    item.record = record(item.id, item.at, {
      materialKind: "flat", color: "#ffffff", unlit: true, texture: item.texture, alphaCutoff: item.grid.alphaCutoff, doubleSided: true,
      vertices: {
        count: 4,
        positions: corners.flatMap(([x, y]) => [0, 1, 2].map((i) => (x * right[i] + y * up[i]) * r)),
        normals: corners.flatMap(() => [normal[0], normal[1], normal[2]]),
        // The bake camera's up is the top of its tile.
        uvs: corners.flatMap(([x, y]) => [u + (x + 1) / 2 * width, v + (1 - y) / 2 * height]),
        indices: [0, 1, 2, 0, 2, 3],
      },
    });
    return item.record;
  }

  // What one cell shows at one tier. A cell without a simpler asset keeps its
  // full objects, so that it never vanishes for lack of one.
  async function loadCell(cell: Item, tier: string, base: string): Promise<Item> {
    if (tier === "impostor") {
      const billboards = impostors(cell, base);
      if (billboards.length) return { billboards };
    }
    if (tier !== "full" && cell.hlodMeshUri) {
      const url = resolveURL(cell.hlodMeshUri, base), id = "world/" + cell.key + "/hlod";
      if (modelAsset.test(url)) return { models: [{ id, src: url, x: cell.center[0], y: cell.center[1], z: cell.center[2] }] };
      try {
        const vertices = decodeProxy(await fetchBytes(url));
        return { objects: [record(id, cell.center, { materialKind: "standard", color: "#9a9a9a", roughness: 0.9, vertices })] };
      } catch (error) {
        warnOnce("world stream: HLOD " + url + ": " + String((error as Error).message || error));
      }
    }
    return {
      models: cell.objects.filter((o: Item) => o.assetUri).map((o: Item) => ({
        id: "world/" + cell.key + "/" + o.id, src: resolveURL(o.assetUri, base),
        x: cell.origin[0] + o.cellOffset[0], y: cell.origin[1] + o.cellOffset[1], z: cell.origin[2] + o.cellOffset[2],
      })),
    };
  }

  function startStream(host: Host, setting: Item): void {
    const stream = (window as any).__gosx_scene3d_world_stream_api;
    const base = resolveURL(setting.manifestUri, document.baseURI);
    const key = host.streamKey;
    fetchBytes(base).then((buffer) => {
      if (host.streamKey !== key) return;
      const bytes = new Uint8Array(buffer);
      const binary = bytes.length > 4 && new DataView(buffer).getUint32(0, true) === stream.MANIFEST_MAGIC;
      host.stream = stream.createWorldStreamController({
        manifest: binary ? bytes : JSON.parse(new TextDecoder().decode(bytes)),
        loadRadius: setting.loadRadius, unloadRadius: setting.unloadRadius,
        hlodDistance: setting.hlodDistance, impostorDistance: setting.impostorDistance,
        maxResidentCells: setting.maxResidentCells,
        // A cell changes tier only this far past the distance.
        tierHysteresis: setting.cellSize > 0 ? setting.cellSize * 0.05 : undefined,
        loadCell: (cell: Item, tier: string) => loadCell(cell, tier, base),
      });
      redraw(base);
    }).catch((error) => warnOnce("world stream: " + String(error.message || error)));
  }

  // Loads and evicts cells for this camera and returns what the resident ones
  // draw. Models load through the scene's own model pipeline.
  function streamFrame(host: Host, state: Item, setting: Item | null, camera: Item): Item[] {
    const key = setting && setting.manifestUri ? JSON.stringify(setting) : "";
    if (key !== host.streamKey) {
      host.stream?.dispose();
      host.stream = null;
      host.streamKey = key;
      if (key) startStream(host, setting!);
    }
    const position: Vec = [camera.x, camera.y, camera.z];
    const objects: Item[] = [], models: Item[] = [];
    if (host.stream) {
      const pitch = camera.rotationX, yaw = camera.rotationY;
      host.stream.update(position, [-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)])
        .then((report: Item) => { if (report.loaded.length || report.pending) redraw(key); })
        .catch((error: Error) => warnOnce("world stream: " + String(error.message || error)));
      const tiers: Record<string, number> = { full: 0, hlod: 0, impostor: 0 };
      for (const entry of host.stream.getResidentCells()) {
        tiers[entry.tier]++;
        const content = entry.payload || {};
        if (content.models) models.push(...content.models);
        if (content.objects) objects.push(...content.objects);
        if (content.billboards) for (const item of content.billboards) objects.push(faceCamera(item, position)!);
      }
      state._modelStatusMount?.setAttribute("data-gosx-scene3d-world-stream",
        "full:" + tiers.full + " hlod:" + tiers.hlod + " impostor:" + tiers.impostor);
    }
    const signature = models.map((model) => model.id).sort().join("|");
    if (signature !== host.models) {
      host.models = signature;
      state._worldModels = api().sceneModels({ models });
      const done = api().applySceneCommands(state, [{ kind: 10, data: { models: state.models || [] } }]);
      Promise.resolve(done).then(() => redraw(key), () => {});
    }
    return objects;
  }

  // ---- The frame ----

  function frame(state: Item, environment: Item, camera: Item, lists: Record<string, Item[]>, hierarchy: any): any {
    let host = hosts.get(state);
    if (!host) hosts.set(state, host = { originKey: "", origin: null, epoch: -1, views: new WeakMap(), streamKey: "", stream: null, models: "" });
    const world = api().sceneRenderCamera(camera);
    const streamed = streamFrame(host, state, environment.worldStream?.enabled ? environment.worldStream : null, world);
    if (streamed.length) lists.objects = lists.objects.concat(streamed);
    const setting = [environment.floatingOrigin, environment.worldStream?.floatingOrigin].find((config) => config && config.enabled);
    const key = setting ? JSON.stringify(setting) : "";
    if (key !== host.originKey) {
      host.originKey = key;
      host.origin = setting ? (window as any).__gosx_scene3d_floating_origin_api.createFloatingOriginState(setting) : null;
      host.epoch = -1;
    }
    if (!host.origin) return { camera, environment, lists, origin: null };
    const state64 = host.origin.update([world.x, world.y, world.z]);
    if (state64.rebaseEpoch !== host.epoch) {
      host.epoch = state64.rebaseEpoch;
      host.views = new WeakMap();
      state._modelStatusMount?.setAttribute("data-gosx-scene3d-floating-origin", state64.origin.join(" "));
    }
    const origin: Vec = state64.origin;
    if (!origin[0] && !origin[1] && !origin[2]) return { camera, environment, lists, origin: null };
    const d: Vec = [-origin[0], -origin[1], -origin[2]];
    hierarchy?.forEach((matrix: any) => { matrix[12] += d[0]; matrix[13] += d[1]; matrix[14] += d[2]; });
    for (const name of Object.keys(lists)) {
      if (Array.isArray(lists[name])) lists[name] = lists[name].map((record) => shift(host!, record, d, hierarchy));
    }
    world.x += d[0];
    world.y += d[1];
    world.z += d[2];
    return { camera: world, environment: shiftEnvironment(environment, d), lists, origin: { x: origin[0], y: origin[1], z: origin[2] } };
  }

  (window as any).__gosx_scene3d_world_host_api = { frame, decodeProxy };
})();
