// Floating origin and world streaming of a mounted scene. The bundle builder
// hands over the scene in world coordinates, in 64-bit numbers, and gets it
// back relative to the floating origin, with the resident world cells added.
// Both renderers draw from that bundle, so neither needs a change of its own.

(function () {
  type Item = Record<string, any>;
  type Vec = [number, number, number];
  interface Entry { view: Item; seen: Item; matrix?: any; transforms?: Float32Array }
  interface Host {
    originKey: string;
    origin: any;
    views: WeakMap<Item, Entry>;
    groups: Map<string, Float64Array>;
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

  // What the renderers build from a record's own data and keep on the record.
  const derived = [["positions", "_cachedPos"], ["sizes", "_cachedSizes"], ["colors", "_cachedColors"],
    ["colors", "_cachedInstanceColors"], ["transforms", "_cachedTransforms"]];
  // The fields that shift() rewrites.
  const shifted = new Set(["x", "y", "z", "parentMatrix", "transforms", "_quantizedTRS", "_lodAt", "lodCenter"]);

  // Brings a view up to date with its record. The view lives as long as the
  // record does, because the renderers keep GPU buffers on it. What they add
  // stays; what the record changed or dropped is replaced or dropped.
  function mirror(entry: Entry, record: Item): Item {
    const view = entry.view, seen = entry.seen;
    for (const key in seen) if (!(key in record)) { delete view[key]; delete seen[key]; }
    for (const [input, cache] of derived) if (seen[input] !== record[input]) delete view[cache];
    for (const key in record) {
      if (seen[key] !== record[key] || shifted.has(key) || !(key in view)) view[key] = seen[key] = record[key];
    }
    return view;
  }

  // A record drawn relative to the origin. A record inside a group, or under
  // another object, is relative to that parent, which has moved already. Its
  // level-of-detail centre is in world coordinates all the same.
  function shift(host: Host, record: Item, d: Vec, isParent: (id: string) => boolean): Item {
    if (!record) return record;
    const inParent = record.parentNode && isParent(record.parentNode);
    // An instanced level keeps that centre in its own position, because its
    // transforms place it (annotateLODRecords in scene/lod_band.go).
    const center = record.lodCenter || (inParent && record.lodGroup && record.transforms ? [record.x || 0, record.y || 0, record.z || 0] : null);
    if (inParent && !center) return record;
    let entry = host.views.get(record);
    if (!entry) host.views.set(record, entry = { view: {}, seen: {} });
    const view = mirror(entry, record);
    if (center) view.lodCenter = moved(center, d);
    if (inParent) return view;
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

  // The world matrices of the groups, moved. These are copies: the hierarchy's
  // own are read again before the next bundle.
  function shiftGroups(host: Host, hierarchy: Map<string, ArrayLike<number>> | null, d: Vec): Map<string, Float64Array> | null {
    if (!hierarchy) return null;
    const out = new Map<string, Float64Array>();
    hierarchy.forEach((source, id) => {
      let matrix = host.groups.get(id);
      if (!matrix) host.groups.set(id, matrix = new Float64Array(16));
      for (let i = 0; i < 16; i++) matrix[i] = i >= 12 && i < 15 ? source[i] + d[i - 12] : source[i];
      out.set(id, matrix);
    });
    return out;
  }

  // Ribbons hold their points as bytes, so the renderer adds the offset after it
  // decodes them.
  function ribbons(state: Item, records: Item[], origin: Item): Item[] {
    const host = hosts.get(state)!, offset = [-origin.x, -origin.y, -origin.z];
    return records.map((record) => {
      let entry = host.views.get(record);
      if (!entry) host.views.set(record, entry = { view: {}, seen: {} });
      return Object.assign(mirror(entry, record), { offset });
    });
  }

  function shiftTransforms(entry: Entry, record: Item, d: Vec): void {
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
    // A packed stream holds places in a cell, and the cell moves.
    const packed = record._quantizedTRS;
    if (packed) {
      const at = packed.bounds;
      entry.view._quantizedTRS = Object.assign({}, packed, { origin: Float32Array.from(packed.origin, (v: number, i: number) => v + d[i]),
        bounds: at && { minX: at.minX + d[0], minY: at.minY + d[1], minZ: at.minZ + d[2], maxX: at.maxX + d[0], maxY: at.maxY + d[1], maxZ: at.maxZ + d[2] },
        expanded: { revision: packed.revision, matrices: held, colors: record.colors } });
    }
  }

  // A place moved by d: {x, y, z} or an array.
  const moved = (p: Item, d: Vec): Item => p.length ? Array.from(p as ArrayLike<number>, (v, i) => v + d[i]) : Object.assign({}, p, { x: (p.x || 0) + d[0], y: (p.y || 0) + d[1], z: (p.z || 0) + d[2] });

  // The view of a feature, with fields moved by the caller. It stays the same
  // object, because the renderers rebuild their buffers for a new one.
  function placed(host: Host, feature: Item, fields: Item): Item {
    let entry = host.views.get(feature);
    if (!entry) host.views.set(feature, entry = { view: {}, seen: {} });
    return Object.assign(mirror(entry, feature), fields);
  }

  function shiftTerrain(host: Host, ground: Item, d: Vec): Item {
    const lift = (at: any) => (Number.isFinite(at) ? at + d[1] : at);
    const sizeX = Number.isFinite(ground.sizeX) ? ground.sizeX : 256;
    const sizeZ = Number.isFinite(ground.sizeZ) ? ground.sizeZ : sizeX;
    const fields: Item = {
      minX: (Number.isFinite(ground.minX) ? ground.minX : -sizeX / 2) + d[0],
      minZ: (Number.isFinite(ground.minZ) ? ground.minZ : -sizeZ / 2) + d[2],
      baseY: (Number.isFinite(ground.baseY) ? ground.baseY : 0) + d[1],
      minHeight: lift(ground.minHeight), maxHeight: lift(ground.maxHeight),
      layers: d[1] && Array.isArray(ground.layers)
        ? ground.layers.map((layer: Item) => {
          if (!layer || typeof layer !== "object") return layer;
          const shifted: Item = Object.assign({}, layer);
          if (Number.isFinite(layer.minHeight)) shifted.minHeight = layer.minHeight + d[1];
          if (Number.isFinite(layer.maxHeight)) shifted.maxHeight = layer.maxHeight + d[1];
          return shifted;
        })
        : ground.layers,
    };
    if (Array.isArray(ground.tiles)) {
      fields.tiles = ground.tiles.map((tile: Item) =>
        Object.assign({}, tile, {
          minX: (tile.minX || 0) + d[0],
          baseY: (tile.baseY || 0) + d[1],
          minZ: (tile.minZ || 0) + d[2],
        }));
    }
    return placed(host, ground, fields);
  }

  function shiftProbe(probe: Item, d: Vec): Item {
    const box = (bounds: any) => (bounds?.min && bounds.max ? { min: moved(bounds.min, d), max: moved(bounds.max, d) } : bounds);
    return Object.assign({}, probe, { position: moved(probe.position || {}, d), influence: box(probe.influence) },
      probe.projection ? { projection: box(probe.projection) } : null);
  }

  // Environment features that sit somewhere in the world.
  function shiftEnvironment(host: Host, environment: Item, d: Vec): Item {
    let out = environment;
    const put = (key: string, feature: any) => { (out === environment ? out = Object.assign({}, environment) : out)[key] = feature; };
    if (environment.terrain) put("terrain", shiftTerrain(host, environment.terrain, d));
    if (Array.isArray(environment.crowds)) put("crowds", environment.crowds.map((crowd) => crowd && placed(host, crowd, moved(crowd, d))));
    if (Array.isArray(environment.areaLights)) {
      put("areaLights", environment.areaLights.map((light) => light && Object.assign({}, light, { position: moved(light.position || [0, 2, 0], d) }))); // the renderers' default
    }
    if (Array.isArray(environment.probes)) put("probes", environment.probes.map((probe) => probe && shiftProbe(probe, d)));
    for (const key of Object.keys(environment)) {
      const feature = environment[key];
      if (!feature || typeof feature !== "object") continue;
      let next: Item | null = key === "terrain" ? (out.terrain || feature) : null;
      const patch = (fields: Item) => { next = Object.assign(next || Object.assign({}, feature), fields); };
      const center = feature.center;
      if (center && typeof center === "object") patch({ center: moved(center, d) });
      if (key === "ocean") {
        // world is the ocean before the move, for what answers in world coordinates (SetProbe).
        const fields: Item = { level: (Number.isFinite(feature.level) ? feature.level : 0) + d[1], world: feature };
        const b = feature.bathymetry;
        if (b && typeof b === "object") {
          const nextB: Item = Object.assign({}, b, {
            minX: b.minX + d[0], maxX: b.maxX + d[0],
            minZ: b.minZ + d[2], maxZ: b.maxZ + d[2],
          });
          if (b.encoding === "signed-sqrt") {
            nextB.heightOffset = (Number.isFinite(b.heightOffset) ? b.heightOffset : 0) + d[1];
          } else {
            nextB.minHeight = b.minHeight + d[1];
            nextB.maxHeight = b.maxHeight + d[1];
          }
          fields.bathymetry = nextB;
        }
        patch(fields);
      } else if (key === "volumetricFog" || key === "volumetrics") {
        const fields: Item = { baseHeight: (Number.isFinite(feature.baseHeight) ? feature.baseHeight : 0) + d[1] };
        if (Array.isArray(feature.lights)) {
          fields.lights = feature.lights.map((light: any) => (
            light && typeof light === "object" && Array.isArray(light.position)
              ? Object.assign({}, light, { position: [light.position[0] + d[0], light.position[1] + d[1], light.position[2] + d[2]] })
              : light
          ));
        }
        patch(fields);
      } else if (key === "waterWakes" && Array.isArray(feature.emitters)) {
        patch({
          emitters: feature.emitters.map((e: any) => (
            e && typeof e === "object" && !e.nodeId
              ? Object.assign({}, e, { x: (e.x || 0) + d[0], z: (e.z || 0) + d[2] })
              : e
          )),
        });
      }
      if (next && next !== (key === "terrain" ? out.terrain : feature)) put(key, next);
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
      state._modelStatusMount?.removeAttribute("data-gosx-scene3d-world-stream");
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
      Promise.resolve(done).then(() => redraw("world-stream"), () => {});
    }
    return objects;
  }

  // ---- The frame ----

  function frame(state: Item, environment: Item, camera: Item, lists: Record<string, Item[]>, hierarchy: any): any {
    let host = hosts.get(state);
    if (!host) hosts.set(state, host = { originKey: "", origin: null, views: new WeakMap(), groups: new Map(), streamKey: "", stream: null, models: "" });
    const world = api().sceneRenderCamera(camera);
    const streamed = streamFrame(host, state, environment.worldStream?.enabled ? environment.worldStream : null, world);
    if (streamed.length) lists.objects = lists.objects.concat(streamed);
    const setting = [environment.floatingOrigin, environment.worldStream?.floatingOrigin].find((config) => config && config.enabled);
    const key = setting ? JSON.stringify(setting) : "";
    if (key !== host.originKey) {
      host.originKey = key;
      host.origin = setting ? (window as any).__gosx_scene3d_floating_origin_api.createFloatingOriginState(setting) : null;
      if (!setting) state._modelStatusMount?.removeAttribute("data-gosx-scene3d-floating-origin");
    }
    // A live change can turn a setting off: the builder then calls once more,
    // so that the cells and their models are dropped.
    state._worldHosted = Boolean(host.streamKey || host.originKey || host.models);
    const unmoved: Item = { camera, environment, lists, hierarchy, origin: null, sourceCamera: null };
    if (!host.origin) return unmoved;
    const state64 = host.origin.update([world.x, world.y, world.z]);
    const origin: Vec = state64.origin;
    state._modelStatusMount?.setAttribute("data-gosx-scene3d-floating-origin", origin.join(" "));
    const d: Vec = [-origin[0], -origin[1], -origin[2]];
    const placedEnvironment = shiftEnvironment(host, environment, d);
    // At the world's own origin too, or a crowd would start anew when the origin moves on.
    if (!origin[0] && !origin[1] && !origin[2]) return Object.assign(unmoved, { environment: placedEnvironment });
    const objects = new Set((lists.objects || []).map((record) => record?.id));
    const isParent = (id: string) => Boolean(hierarchy?.has(id)) || objects.has(id);
    for (const name of Object.keys(lists)) {
      if (Array.isArray(lists[name])) lists[name] = lists[name].map((record) => shift(host!, record, d, isParent));
    }
    const local = Object.assign({}, world, { x: world.x + d[0], y: world.y + d[1], z: world.z + d[2] });
    return {
      camera: local, environment: placedEnvironment, lists, hierarchy: shiftGroups(host, hierarchy, d),
      origin: { x: origin[0], y: origin[1], z: origin[2] }, sourceCamera: world,
    };
  }

  // Part of the world stream API: the two ship in one chunk.
  (window as any).__gosx_scene3d_world_stream_api.host = { frame, ribbons, decodeProxy };
})();
