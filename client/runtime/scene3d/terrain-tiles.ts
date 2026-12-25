// Multi-tile streamed Environment.Terrain runtime (lazy chunk bootstrap-feature-scene3d-terrain-tiles.js).
// Loaded only when environment.terrain.tiles is non-empty. Shares single-terrain
// helpers from window.__gosx_scene3d_terrain_api.tileParts without duplication.

(function() {
  const SCENE_TERRAIN_DEFAULT_LOAD_RADIUS = 1024;
  const SCENE_TERRAIN_SEAM_EPS = 1e-3;
  const SCENE_TERRAIN_SHARED_KEYS = ["layers", "pixelError", "triplanarSlope", "patchBudget", "receiveShadow", "castShadow"];

  const tp = () => {
    const api = (window as any).__gosx_scene3d_terrain_api;
    const [, glModel, , , glPixelScale, , frame, uniforms, vec4s, num, , gpuModel] = api.parts;
    const [look, tint, maxPatches, glLayerUnits, glNormalUnits,
      gpuDisposeModel, gpuEnsureMaterial, gpuPipeline, gpuLayers, gpuGroups, gpuTexture,
      glDisposeModel, glProgram, glLayers, glTexture] = api.tileParts;
    return {
      number: num, look, samples: api.samples, bytes: api.bytes, build: api.build, frame, uniforms, tint, vec4s, maxPatches,
      glPixelScale, glLayerUnits, glNormalUnits,
      gpuDisposeModel, gpuEnsureMaterial, gpuPipeline, gpuModel, gpuLayers, gpuGroups, gpuTexture,
      glDisposeModel, glProgram, glModel, glLayers, glTexture,
    };
  };

  function syncGPUNormals(p: any, entry: any, device: any, model: any): void {
    const fresh = entry.gpuModel !== model;
    p.gpuModel(entry, device, model);
    if (fresh) {
      entry.normalVersion = model.normalsVersion || 0;
      model.normalsDirty = false;
    } else if (model.normalsDirty || (model.normalsVersion || 0) !== (entry.normalVersion || 0)) {
      if (entry.normalTex) entry.normalTex.destroy();
      entry.normalTex = p.gpuTexture(device, model.columns, model.rows, "rgba8unorm", model.normals, 4, "gosx-terrain-normals");
      entry.normalView = entry.normalTex.createView();
      entry.normalVersion = model.normalsVersion || 0;
      model.normalsDirty = false;
      entry.group1 = null;
    }
  }

  function syncGLNormals(p: any, entry: any, gl: any, model: any): void {
    const fresh = entry.glModel !== model;
    p.glModel(entry, gl, model);
    if (fresh) {
      entry.normalVersion = model.normalsVersion || 0;
      model.normalsDirty = false;
    } else if (model.normalsDirty || (model.normalsVersion || 0) !== (entry.normalVersion || 0)) {
      if (entry.normalTex) gl.deleteTexture(entry.normalTex);
      const flip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL), premultiply = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL), alignment = gl.getParameter(gl.UNPACK_ALIGNMENT);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      entry.normalTex = p.glTexture(gl, model.normals, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, true);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply); gl.pixelStorei(gl.UNPACK_ALIGNMENT, alignment);
      entry.normalVersion = model.normalsVersion || 0;
      model.normalsDirty = false;
    }
  }

  // sceneTerrainTileDistance returns the Euclidean XZ distance from (x, z) to a
  // tile's XZ bounding rectangle (0 when inside).
  function sceneTerrainTileDistance(tile: any, x: number, z: number): number {
    const num = tp().number;
    const minX = num(tile && tile.minX, 0);
    const minZ = num(tile && tile.minZ, 0);
    const sizeX = Math.max(0, num(tile && tile.sizeX, 0));
    const sizeZ = Math.max(0, num(tile && tile.sizeZ, sizeX));
    const dx = Math.max(minX - x, 0, x - (minX + sizeX));
    const dz = Math.max(minZ - z, 0, z - (minZ + sizeZ));
    return Math.hypot(dx, dz);
  }

  // sceneTerrainTileKey excludes minX/minZ/baseY so floating-origin shifts reuse
  // the decoded model and its GPU height/normal textures.
  function sceneTerrainTileKey(ir: any): string {
    return [ir.id, ir.columns, ir.rows, ir.src || "", ir.heights ? ir.heights.length : 0, ir.sizeX, ir.sizeZ, ir.heightScale, ir.levels, ir.spacing].join("|");
  }

  function sceneTerrainTileIR(tileIr: any, sharedIr: any): any {
    const merged: any = Object.assign({}, sharedIr, tileIr);
    delete merged.tiles;
    if (!tileIr || tileIr.splat === undefined) delete merged.splat;
    if (sharedIr) {
      for (const key of SCENE_TERRAIN_SHARED_KEYS) {
        if (merged[key] === undefined && sharedIr[key] !== undefined) merged[key] = sharedIr[key];
      }
    }
    return merged;
  }

  function sceneTerrainShiftModel(model: any, minX: number, minZ: number, baseY: number): void {
    if (model.minX === minX && model.minZ === minZ && model.baseY === baseY) return;
    model.minX = minX;
    model.minZ = minZ;
    model.baseY = baseY;
    model.shadowID = 0; // the shadow map belongs to the old place
  }

  // sceneTerrainTileModelFor caches a tile's decoded CPU model on entry, loading
  // inline heights or fetching src once. Origin shifts update minX/minZ/baseY in
  // place (nodeMin/nodeMax stay relative to baseY) so GPU height textures stay put.
  function sceneTerrainTileModelFor(entry: any, tileIr: any, sharedIr: any): any {
    const p = tp();
    const merged = sceneTerrainTileIR(tileIr, sharedIr);
    const key = sceneTerrainTileKey(merged);
    const source = typeof merged.heights === "string" && merged.heights ? merged.heights : "";
    const minX = p.number(merged.minX, 0);
    const minZ = p.number(merged.minZ, 0);
    const baseY = p.number(merged.baseY, 0);
    entry.targetMinX = minX;
    entry.targetMinZ = minZ;
    entry.targetBaseY = baseY;
    if (entry.modelKey === key && entry.modelSource === source) {
      if (entry.model) {
        sceneTerrainShiftModel(entry.model, minX, minZ, baseY);
        if (entry.model.ir !== merged) {
          if (p.look(entry.model.ir) !== p.look(merged)) {
            entry.model = Object.assign({}, entry.model, { ir: merged });
          } else {
            entry.model.ir = merged;
          }
        }
      }
      return entry.model;
    }
    entry.modelKey = key;
    entry.modelSource = source;
    entry.model = null;
    entry.modelError = "";
    const count = Math.floor(merged.columns) * Math.floor(merged.rows);
    if (source) {
      try {
        const samples = p.samples(p.bytes(source), count);
        if (samples) entry.model = p.build(merged, samples);
        else entry.modelError = "heights";
      } catch (_error) {
        entry.modelError = "heights";
      }
    } else if (typeof merged.src === "string" && merged.src && typeof fetch === "function") {
      fetch(merged.src).then(function(response: any) {
        const status = response && typeof response.status === "number" ? response.status : 0;
        if (!response || response.ok === false || (status !== 0 && (status < 200 || status >= 300))) {
          throw new Error("terrain src HTTP " + (status || "error"));
        }
        return response.arrayBuffer();
      }).then(function(buffer: ArrayBuffer) {
        if (entry.modelKey !== key || entry.modelSource !== source) return;
        const samples = p.samples(new Uint8Array(buffer), count);
        if (samples) {
          const built = p.build(merged, samples);
          sceneTerrainShiftModel(built, entry.targetMinX, entry.targetMinZ, entry.targetBaseY);
          entry.model = built;
        } else {
          entry.modelError = "src";
        }
      }, function() {
        if (entry.modelKey === key && entry.modelSource === source) entry.modelError = "src";
      });
    } else {
      entry.modelError = "heights";
    }
    return entry.model;
  }

  function sceneTerrainBlendNormalPair(dA: Uint8Array, oA: number, dB: Uint8Array, oB: number): number {
    const ax = dA[oA] / 255 * 2 - 1, ay = dA[oA + 1] / 255 * 2 - 1, az = dA[oA + 2] / 255 * 2 - 1;
    const bx = dB[oB] / 255 * 2 - 1, by = dB[oB + 1] / 255 * 2 - 1, bz = dB[oB + 2] / 255 * 2 - 1;
    const sx = ax + bx, sy = ay + by, sz = az + bz;
    const len = Math.hypot(sx, sy, sz) || 1;
    const r = Math.round((sx / len * 0.5 + 0.5) * 255);
    const g = Math.round((sy / len * 0.5 + 0.5) * 255);
    const b = Math.round((sz / len * 0.5 + 0.5) * 255);
    let changed = 0;
    if (dA[oA] !== r || dA[oA + 1] !== g || dA[oA + 2] !== b) {
      dA[oA] = r; dA[oA + 1] = g; dA[oA + 2] = b; dA[oA + 3] = 255;
      changed |= 1;
    }
    if (dB[oB] !== r || dB[oB + 1] !== g || dB[oB + 2] !== b) {
      dB[oB] = r; dB[oB + 1] = g; dB[oB + 2] = b; dB[oB + 3] = 255;
      changed |= 2;
    }
    return changed;
  }

  // sceneTerrainTileBlendSeam symmetrically averages mip-0 normal map texels
  // along shared X or Z edges of two adjacent tiles and marks changed models dirty.
  function sceneTerrainTileBlendSeam(modelA: any, modelB: any): boolean {
    if (!modelA || !modelB || modelA === modelB) return false;
    const nA = modelA.normals && modelA.normals[0], nB = modelB.normals && modelB.normals[0];
    if (!nA || !nB || !nA.data || !nB.data) return false;
    const eps = SCENE_TERRAIN_SEAM_EPS;
    const dA: Uint8Array = nA.data, dB: Uint8Array = nB.data;
    let changed = 0;
    const aMaxX = modelA.minX + modelA.sizeX, bMaxX = modelB.minX + modelB.sizeX;
    const aMaxZ = modelA.minZ + modelA.sizeZ, bMaxZ = modelB.minZ + modelB.sizeZ;
    const touchRight = Math.abs(aMaxX - modelB.minX) <= eps;
    const touchLeft = Math.abs(bMaxX - modelA.minX) <= eps;
    if (touchRight || touchLeft) {
      const zLo = Math.max(modelA.minZ, modelB.minZ), zHi = Math.min(aMaxZ, bMaxZ);
      if (zHi - zLo > eps) {
        const colA = touchRight ? modelA.columns - 1 : 0;
        const colB = touchRight ? 0 : modelB.columns - 1;
        for (let rA = 0; rA < modelA.rows; rA++) {
          const z = modelA.minZ + rA * modelA.texelZ;
          if (z < zLo - eps || z > zHi + eps) continue;
          const rB = Math.max(0, Math.min(modelB.rows - 1, Math.round((z - modelB.minZ) / modelB.texelZ)));
          changed |= sceneTerrainBlendNormalPair(dA, (rA * modelA.columns + colA) * 4, dB, (rB * modelB.columns + colB) * 4);
        }
      }
    }
    const touchTop = Math.abs(aMaxZ - modelB.minZ) <= eps;
    const touchBottom = Math.abs(bMaxZ - modelA.minZ) <= eps;
    if (touchTop || touchBottom) {
      const xLo = Math.max(modelA.minX, modelB.minX), xHi = Math.min(aMaxX, bMaxX);
      if (xHi - xLo > eps) {
        const rowA = touchTop ? modelA.rows - 1 : 0;
        const rowB = touchTop ? 0 : modelB.rows - 1;
        for (let cA = 0; cA < modelA.columns; cA++) {
          const x = modelA.minX + cA * modelA.texelX;
          if (x < xLo - eps || x > xHi + eps) continue;
          const cB = Math.max(0, Math.min(modelB.columns - 1, Math.round((x - modelB.minX) / modelB.texelX)));
          changed |= sceneTerrainBlendNormalPair(dA, (rowA * modelA.columns + cA) * 4, dB, (rowB * modelB.columns + cB) * 4);
        }
      }
    }
    if (changed & 1) { modelA.normalsDirty = true; modelA.normalsVersion = (modelA.normalsVersion || 0) + 1; }
    if (changed & 2) { modelB.normalsDirty = true; modelB.normalsVersion = (modelB.normalsVersion || 0) + 1; }
    return changed !== 0;
  }

  function sceneTerrainBlendCorners(active: any[]): void {
    const buckets = new Map<string, any[]>();
    for (let i = 0; i < active.length; i++) {
      const model = active[i].model;
      const n0 = model && model.normals && model.normals[0];
      if (!n0 || !n0.data) continue;
      const cols = model.columns, rows = model.rows;
      const corners = [
        [0, 0, model.minX, model.minZ],
        [cols - 1, 0, model.minX + model.sizeX, model.minZ],
        [0, rows - 1, model.minX, model.minZ + model.sizeZ],
        [cols - 1, rows - 1, model.minX + model.sizeX, model.minZ + model.sizeZ],
      ];
      for (let k = 0; k < 4; k++) {
        const [c, r, wx, wz] = corners[k];
        const key = Math.round(wx / SCENE_TERRAIN_SEAM_EPS) + ":" + Math.round(wz / SCENE_TERRAIN_SEAM_EPS);
        let list = buckets.get(key);
        if (!list) buckets.set(key, list = []);
        list.push({ model, data: n0.data, offset: (r * cols + c) * 4 });
      }
    }
    for (const list of buckets.values()) {
      if (list.length < 2) continue;
      let sx = 0, sy = 0, sz = 0;
      for (let i = 0; i < list.length; i++) {
        const { data, offset } = list[i];
        sx += data[offset] / 255 * 2 - 1;
        sy += data[offset + 1] / 255 * 2 - 1;
        sz += data[offset + 2] / 255 * 2 - 1;
      }
      const len = Math.hypot(sx, sy, sz) || 1;
      const r = Math.round((sx / len * 0.5 + 0.5) * 255);
      const g = Math.round((sy / len * 0.5 + 0.5) * 255);
      const b = Math.round((sz / len * 0.5 + 0.5) * 255);
      for (let i = 0; i < list.length; i++) {
        const { model, data, offset } = list[i];
        if (data[offset] !== r || data[offset + 1] !== g || data[offset + 2] !== b) {
          data[offset] = r; data[offset + 1] = g; data[offset + 2] = b; data[offset + 3] = 255;
          model.normalsDirty = true;
          model.normalsVersion = (model.normalsVersion || 0) + 1;
        }
      }
    }
  }

  // sceneTerrainActiveTiles maintains res.tiles within tileLoadRadius/tileUnloadRadius,
  // returns ready active entries and evicted entries for GPU disposal, and blends seams
  // between newly ready adjacent tiles.
  function sceneTerrainActiveTiles(res: any, ir: any, camera: any): { active: any[]; evicted: any[]; state: string; error: string } {
    const p = tp();
    const tiles: any[] = Array.isArray(ir && ir.tiles) ? ir.tiles : [];
    const map: Map<string, any> = res.tiles instanceof Map ? res.tiles : (res.tiles = new Map());
    const loadRadius = ir && typeof ir.tileLoadRadius === "number" && ir.tileLoadRadius > 0
      ? ir.tileLoadRadius
      : SCENE_TERRAIN_DEFAULT_LOAD_RADIUS;
    const unloadRadius = ir && typeof ir.tileUnloadRadius === "number" && ir.tileUnloadRadius >= loadRadius
      ? ir.tileUnloadRadius
      : Math.max(loadRadius * 1.25, loadRadius + 64);
    const cx = p.number(camera && camera.x, 0);
    const cz = p.number(camera && camera.z, 0);
    const seen = new Set<string>();
    const evicted: any[] = [];
    for (let i = 0; i < tiles.length; i++) {
      const tileIr = tiles[i];
      const id = tileIr && tileIr.id != null ? String(tileIr.id) : "";
      if (!id) continue;
      seen.add(id);
      const dist = sceneTerrainTileDistance(tileIr, cx, cz);
      const entry = map.get(id);
      if (!entry) {
        if (dist <= loadRadius) {
          map.set(id, { id, tileIr, model: null, modelKey: "", modelSource: "", modelError: "", seamPeers: new WeakSet() });
        }
      } else if (dist > unloadRadius) {
        entry.modelKey = "";
        evicted.push(entry);
        map.delete(id);
      } else {
        entry.tileIr = tileIr;
      }
    }
    for (const [id, entry] of Array.from(map.entries())) {
      if (!seen.has(id)) {
        entry.modelKey = "";
        evicted.push(entry);
        map.delete(id);
      }
    }
    const active: any[] = [];
    let pending = 0, failed = 0, error = "";
    for (const entry of map.values()) {
      const prev = entry.model;
      const model = sceneTerrainTileModelFor(entry, entry.tileIr, ir);
      if (model) {
        if (model !== prev) entry.seamPeers = new WeakSet();
        active.push(entry);
      } else if (entry.modelError) {
        failed++;
        error = entry.modelError;
      } else {
        pending++;
      }
    }
    let paired = false;
    for (let i = 0; i < active.length; i++) {
      const a = active[i];
      for (let j = i + 1; j < active.length; j++) {
        const b = active[j];
        if (a.seamPeers.has(b.model) && b.seamPeers.has(a.model)) continue;
        sceneTerrainTileBlendSeam(a.model, b.model);
        a.seamPeers.add(b.model);
        b.seamPeers.add(a.model);
        paired = true;
      }
    }
    if (paired) sceneTerrainBlendCorners(active);
    const state = active.length > 0 ? "ready" : pending > 0 ? "pending" : failed > 0 ? "failed" : "ready";
    return { active, evicted, state, error: state === "failed" ? error : "" };
  }

  function sceneTerrainGPUDisposeTile(entry: any): void {
    if (!entry) return;
    tp().gpuDisposeModel(entry);
    for (const key of ["patchBuffer", "uniform"]) { if (entry[key]) entry[key].destroy(); entry[key] = null; }
    if (entry.shadowGPU) {
      for (const key of ["patches", "uniform"]) { if (entry.shadowGPU[key]) entry.shadowGPU[key].destroy(); entry.shadowGPU[key] = null; }
      entry.shadowGPU.group = null; entry.shadowGPU.key = ""; entry.shadowGPU = null;
    }
    entry.uniformData = null;
  }

  function sceneTerrainGPUDisposeAll(res: any): void {
    if (res && res.tiles instanceof Map) {
      for (const entry of res.tiles.values()) sceneTerrainGPUDisposeTile(entry);
      res.tiles.clear();
    }
  }

  function sceneTerrainGPUDrawTiles(res: any, pass: any, o: any, ir: any): string {
    const p = tp();
    const { active, evicted, state, error } = sceneTerrainActiveTiles(res, ir, o.camera);
    for (let i = 0; i < evicted.length; i++) sceneTerrainGPUDisposeTile(evicted[i]);
    res.count = 0;
    res.modelError = state === "failed" ? (error || "") : "";
    if (active.length === 0) return state;
    p.gpuEnsureMaterial(res, o, ir);
    const pipeline = p.gpuPipeline(res, o);
    const validation = o.validation && o.validation.get(pipeline);
    if (validation && !validation.ready) return "pending";
    const drawPipeline = validation && validation.pipeline || pipeline;
    const tint = p.tint();
    let total = 0;
    for (let i = 0; i < active.length; i++) {
      const entry = active[i], model = entry.model;
      syncGPUNormals(p, entry, o.device, model);
      entry.whiteView = res.whiteView; entry.clamp = res.clamp; entry.repeat = res.repeat;
      entry.material = res.material; entry.slot = res.slot; entry.layout = res.layout;
      const flags = p.gpuLayers(entry, o, model);
      const count = p.frame(entry, model, o.camera, o.viewProj, o.height, 1);
      if (!entry.uniformData) entry.uniformData = new Float32Array(p.vec4s * 4);
      if (!entry.uniform) entry.uniform = o.device.createBuffer({ label: "gosx-terrain-uniform", size: entry.uniformData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      p.uniforms(model, entry.ranges, flags, tint, entry.uniformData);
      o.device.queue.writeBuffer(entry.uniform, 0, entry.uniformData);
      if (count > 0) {
        if (!entry.patchBuffer || entry.patchBuffer.size < entry.patches.byteLength) {
          if (entry.patchBuffer) entry.patchBuffer.destroy();
          entry.patchBuffer = o.device.createBuffer({ label: "gosx-terrain-patches", size: Math.max(p.maxPatches * 16, entry.patches.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        }
        o.device.queue.writeBuffer(entry.patchBuffer, 0, entry.patches, 0, count * 4);
        p.gpuGroups(entry, o);
        pass.setPipeline(drawPipeline);
        pass.setBindGroup(0, o.frameGroup);
        pass.setBindGroup(1, entry.group1, [0]);
        pass.setBindGroup(2, entry.group2);
        pass.setVertexBuffer(0, entry.patchBuffer);
        pass.setIndexBuffer(res.index, "uint16");
        pass.drawIndexed(res.indexCount, count);
        total += count;
      }
    }
    res.count = total;
    return state;
  }

  function sceneTerrainGLDisposeTile(entry: any, gl: any): void {
    if (!entry) return;
    tp().glDisposeModel(entry, gl);
    if (entry.vao) gl.deleteVertexArray(entry.vao);
    if (entry.patchBuffer) gl.deleteBuffer(entry.patchBuffer);
    if (entry.shadowGL) {
      if (entry.shadowGL.vao) gl.deleteVertexArray(entry.shadowGL.vao);
      if (entry.shadowGL.patches) gl.deleteBuffer(entry.shadowGL.patches);
      entry.shadowGL.key = ""; entry.shadowGL = null;
    }
    entry.vao = null; entry.patchBuffer = null; entry.patchBufferBytes = 0; entry.uniformData = null;
  }

  function sceneTerrainGLDisposeAll(res: any, gl: any): void {
    if (res && res.tiles instanceof Map) {
      for (const entry of res.tiles.values()) sceneTerrainGLDisposeTile(entry, gl);
      res.tiles.clear();
    }
  }

  function sceneTerrainGLTileVAO(entry: any, gl: any, indexBuffer: any, byteLength: number): void {
    const p = tp();
    if (!entry.vao) entry.vao = gl.createVertexArray();
    if (!entry.patchBuffer || (entry.patchBufferBytes || 0) < byteLength) {
      gl.bindVertexArray(entry.vao);
      if (!entry.patchBuffer) entry.patchBuffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, entry.patchBuffer);
      const alloc = Math.max(p.maxPatches * 16, byteLength);
      gl.bufferData(gl.ARRAY_BUFFER, alloc, gl.DYNAMIC_DRAW);
      entry.patchBufferBytes = alloc;
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0);
      gl.vertexAttribDivisor(0, 1);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
      gl.bindVertexArray(null);
    }
  }

  function sceneTerrainGLDrawTiles(res: any, gl: any, o: any, ir: any): string {
    const p = tp();
    const { active, evicted, state, error } = sceneTerrainActiveTiles(res, ir, o.camera);
    for (let i = 0; i < evicted.length; i++) sceneTerrainGLDisposeTile(evicted[i], gl);
    res.count = 0;
    res.modelError = state === "failed" ? (error || "") : "";
    if (active.length === 0) return state;
    const program = p.glProgram(res, gl, o);
    res.viewHeight = o.height;
    const u = program.uniforms;
    const units = [0, 1].concat(p.glLayerUnits, p.glNormalUnits);
    const repeatUnits = p.glLayerUnits.concat(p.glNormalUnits);
    const tint = p.tint();
    let total = 0, bound = false;
    for (let i = 0; i < active.length; i++) {
      const entry = active[i], model = entry.model;
      syncGLNormals(p, entry, gl, model);
      const count = p.frame(entry, model, o.camera, o.viewProj, o.height, p.glPixelScale);
      if (count <= 0) continue;
      if (!bound) {
        bound = true;
        gl.useProgram(program.program);
        if (typeof o.prepare === "function") o.prepare(u, { color: "#ffffff", roughness: 1, metalness: 0 });
        if (u.receiveShadow) gl.uniform1i(u.receiveShadow, ir.receiveShadow === false ? 0 : 1);
        for (const unit of repeatUnits) gl.bindSampler(unit, res.repeat);
        gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.depthFunc(gl.LEQUAL);
      }
      const { flags, layerTextures, normalTextures } = p.glLayers(res, gl, o, model.ir);
      if (!entry.uniformData) entry.uniformData = new Float32Array(p.vec4s * 4);
      p.uniforms(model, entry.ranges, flags, tint, entry.uniformData);
      gl.uniform4fv(u.terrain, entry.uniformData);
      const textures = [entry.normalTex, entry.splatTex].concat(layerTextures, normalTextures);
      for (let t = 0; t < units.length; t++) {
        gl.activeTexture(gl.TEXTURE0 + units[t]);
        gl.bindTexture(gl.TEXTURE_2D, textures[t]);
        if (u.terrainMaps[t]) gl.uniform1i(u.terrainMaps[t], units[t]);
      }
      gl.activeTexture(gl.TEXTURE0 + res.heightUnit);
      gl.bindTexture(gl.TEXTURE_2D, entry.heightTex);
      gl.uniform1i(u.terrainHeights, res.heightUnit);
      sceneTerrainGLTileVAO(entry, gl, res.indexBuffer, entry.patches.byteLength);
      gl.bindVertexArray(entry.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, entry.patchBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, entry.patches, 0, count * 4);
      gl.drawElementsInstanced(gl.TRIANGLES, res.indexCount, gl.UNSIGNED_SHORT, 0, count);
      total += count;
    }
    if (bound) {
      for (const unit of repeatUnits) gl.bindSampler(unit, null);
      gl.bindVertexArray(null);
      gl.activeTexture(gl.TEXTURE0);
      if (o.textureCache) o.textureCache._sceneTextureEpoch = (o.textureCache._sceneTextureEpoch || 0) + 1;
      if (o.program) gl.useProgram(o.program);
    }
    res.count = total;
    return state;
  }

  function sceneTerrainGLShadowTiles(res: any, gl: any, o: any, ir: any, shadowSelection: any, glDepth: any, identity: any): any {
    const p = tp();
    const { active, evicted } = sceneTerrainActiveTiles(res, ir, o.camera);
    for (let i = 0; i < evicted.length; i++) sceneTerrainGLDisposeTile(evicted[i], gl);
    if (active.length === 0) return null;
    const depth = res.depth || (res.depth = glDepth(res, gl));
    const items: any[] = [], keys: string[] = [];
    for (let i = 0; i < active.length; i++) {
      const entry = active[i], model = entry.model;
      syncGLNormals(p, entry, gl, model);
      const shadow = shadowSelection(entry, model, o.camera, res.viewHeight || o.height, p.glPixelScale);
      let tileDepth = entry.shadowGL;
      if (!tileDepth) {
        tileDepth = entry.shadowGL = { vao: gl.createVertexArray(), patches: gl.createBuffer(), uniforms: new Float32Array(p.vec4s * 4), key: "" };
        gl.bindVertexArray(tileDepth.vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, tileDepth.patches);
        gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0); gl.vertexAttribDivisor(0, 1);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, res.indexBuffer);
        gl.bindVertexArray(null);
      }
      if (tileDepth.key !== shadow.key) {
        gl.bindBuffer(gl.ARRAY_BUFFER, tileDepth.patches);
        gl.bufferData(gl.ARRAY_BUFFER, shadow.patches.subarray(0, shadow.count * 4), gl.DYNAMIC_DRAW);
        p.uniforms(model, shadow.ranges, [0, 0, 0, 0], false, tileDepth.uniforms);
        tileDepth.key = shadow.key;
      }
      if (shadow.count > 0) items.push({ entry, shadow, tileDepth });
      keys.push(entry.id + "@" + shadow.key);
    }
    if (items.length === 0) return null;
    const camera = o.camera || {};
    return {
      key: keys.join("|"),
      draw(light: any) {
        gl.useProgram(depth.program);
        gl.uniformMatrix4fv(depth.view, false, identity);
        gl.uniformMatrix4fv(depth.proj, false, light);
        gl.uniform3f(depth.eye, p.number(camera.x, 0), p.number(camera.y, 0), p.number(camera.z, 0));
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          gl.uniform4fv(depth.terrain, item.tileDepth.uniforms);
          gl.activeTexture(gl.TEXTURE0 + res.heightUnit);
          gl.bindTexture(gl.TEXTURE_2D, item.entry.heightTex);
          gl.uniform1i(depth.heights, res.heightUnit);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindVertexArray(item.tileDepth.vao);
          gl.drawElementsInstanced(gl.TRIANGLES, res.indexCount, gl.UNSIGNED_SHORT, 0, item.shadow.count);
        }
        gl.bindVertexArray(null);
      },
    };
  }

  function sceneTerrainGPUShadowTiles(res: any, o: any, ir: any, shadowSelection: any, gpuDepth: any): any {
    const p = tp();
    const { active, evicted } = sceneTerrainActiveTiles(res, ir, o.camera);
    for (let i = 0; i < evicted.length; i++) sceneTerrainGPUDisposeTile(evicted[i]);
    if (active.length === 0) return null;
    const depth = res.depth || (res.depth = gpuDepth(o));
    const items: any[] = [], keys: string[] = [];
    let eyeDirty = false;
    for (let i = 0; i < active.length; i++) {
      const entry = active[i], model = entry.model;
      syncGPUNormals(p, entry, o.device, model);
      const shadow = shadowSelection(entry, model, o.camera, o.height, 1);
      let tileDepth = entry.shadowGPU;
      if (!tileDepth) {
        tileDepth = entry.shadowGPU = {
          key: "", uniforms: new Float32Array(p.vec4s * 4),
          uniform: o.device.createBuffer({ label: "gosx-terrain-shadow", size: p.vec4s * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
          patches: null, group: null, view: null,
        };
      }
      if (tileDepth.key !== shadow.key) {
        if (!tileDepth.patches || tileDepth.patches.size !== shadow.patches.byteLength) {
          tileDepth.patches?.destroy();
          tileDepth.patches = o.device.createBuffer({ label: "gosx-terrain-shadow", size: shadow.patches.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        }
        if (shadow.count > 0) o.device.queue.writeBuffer(tileDepth.patches, 0, shadow.patches, 0, shadow.count * 4);
        p.uniforms(model, shadow.ranges, [0, 0, 0, 0], false, tileDepth.uniforms);
        o.device.queue.writeBuffer(tileDepth.uniform, 0, tileDepth.uniforms);
        tileDepth.key = shadow.key;
        eyeDirty = true;
      }
      if (tileDepth.view !== entry.heightView) {
        tileDepth.view = entry.heightView;
        tileDepth.group = o.device.createBindGroup({ label: "gosx-terrain-shadow", layout: depth.layout, entries: [
          { binding: 0, resource: { buffer: tileDepth.uniform } }, { binding: 1, resource: entry.heightView }, { binding: 4, resource: { buffer: depth.eye } },
        ] });
      }
      if (shadow.count > 0) items.push({ shadow, tileDepth });
      keys.push(entry.id + "@" + shadow.key);
    }
    if (eyeDirty) {
      const camera = o.camera || {};
      o.device.queue.writeBuffer(depth.eye, 0, new Float32Array([p.number(camera.x, 0), p.number(camera.y, 0), p.number(camera.z, 0), 0]));
    }
    if (items.length === 0) return null;
    return {
      key: keys.join("|"),
      draw(pass: any, shadowGroup: any, offset: number) {
        pass.setPipeline(o.require(depth.pipeline));
        pass.setBindGroup(0, shadowGroup, [offset]);
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          pass.setBindGroup(1, item.tileDepth.group);
          pass.setVertexBuffer(0, item.tileDepth.patches);
          pass.setIndexBuffer(res.index, "uint16");
          pass.drawIndexed(res.indexCount, item.shadow.count);
        }
      },
    };
  }

  if (typeof window !== "undefined") {
    (window as any).__gosx_scene3d_terrain_tiles_api = {
      active: sceneTerrainActiveTiles,
      drawGPU: sceneTerrainGPUDrawTiles,
      drawGL: sceneTerrainGLDrawTiles,
      disposeGPU: sceneTerrainGPUDisposeAll,
      disposeGL: sceneTerrainGLDisposeAll,
      disposeGPUTile: sceneTerrainGPUDisposeTile,
      disposeGLTile: sceneTerrainGLDisposeTile,
      shadowGPU: sceneTerrainGPUShadowTiles,
      shadowGL: sceneTerrainGLShadowTiles,
      tileDistance: sceneTerrainTileDistance,
      tileModelFor: sceneTerrainTileModelFor,
      blendSeam: sceneTerrainTileBlendSeam,
    };
  }
})();
