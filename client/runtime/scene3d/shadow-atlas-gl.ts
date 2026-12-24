// The WebGL2 shadow atlas draw: the tiles of one depth texture, which the
// surface shader of the renderer chunk reads. Part of the planner's chunk, so
// only a page with atlas lights carries it.

// sceneWebGLPlanShadowAtlas places the lights' tiles and fits their matrices.
// frame carries { camera, view, aspect, bounds, spotMatrix, cascadeMatrices }.
function sceneWebGLPlanShadowAtlas(lights: any[], atlasSize: number = 4096, maxPixels: number = 0, maxMapPixels?: number, frame: any = {}) {
  const planner = window.__gosx_scene3d_shadows_api, cam = frame.camera || {}, size = planner.sceneShadowAtlasSize(atlasSize), bounds = frame.bounds;
  const cascades = (light: any) => cam.kind === "orthographic" || cam.mode === "ortho2d" ? 1 : Math.max(1, Math.min(4, Math.floor(sceneNumber(light.shadowCascades, 1))));
  const requests = planner.sceneShadowAtlasRequests(lights, cam, maxPixels, size, maxMapPixels, cascades);
  return planner.sceneShadowAtlasPlan(requests, size, bounds, (req: any, tileSize: number) => {
    const light = req.light;
    if (req.kind === "point") {
      return { matrices: planner.sceneShadowAtlasPointMatrices(sceneNumber(light.x, 0), sceneNumber(light.y, 0), sceneNumber(light.z, 0), planner.sceneShadowAtlasPointRange(light, bounds), true), splitFars: [] as number[], biasScales: [] as number[] };
    }
    if (!bounds) return { matrices: [], splitFars: [] as number[], biasScales: [] as number[] };
    if (req.tileCount === 1) return { matrices: [frame.spotMatrix(light, bounds)], splitFars: [sceneNumber(cam.far, 100)], biasScales: [1] };
    const slot = { size: tileSize, numCascades: req.tileCount, cascades: Array.from({ length: req.tileCount }, (): any => ({})) };
    frame.cascadeMatrices(light, slot, bounds, frame.view, cam.fov, frame.aspect, cam.near, cam.far);
    return { matrices: slot.cascades.map((c) => c.lightMatrix), splitFars: slot.cascades.map((c) => c.splitFar), biasScales: slot.cascades.map((c) => c.biasScale) };
  });
}

// createSceneWebGLShadowAtlasHelper owns the atlas texture. Its slot binds like
// a shadow slot without cascades of its own. Each tile keeps the hash of what
// it last drew, so an unchanged tile is not drawn again.
function createSceneWebGLShadowAtlasHelper(gl: any, buffer: () => any, atlasSize: number = 4096) {
  let framebuffer: any = null, texture: any = null, size = 0;
  const tiles = new Map(), block = new ArrayBuffer(6672);
  const slot: any = { external: true, numCascades: 0, cascades: [], depthTexture: null };
  let layout = "";
  function release() {
    if (framebuffer) gl.deleteFramebuffer(framebuffer); if (texture) gl.deleteTexture(texture); framebuffer = texture = slot.depthTexture = null; size = 0; tiles.clear();
  }
  function ensure(wanted: number) {
    const limit = gl.getParameter ? gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096 : 4096; const want = window.__gosx_scene3d_shadows_api.sceneShadowAtlasSize(Math.min(limit, sceneNumber(wanted, atlasSize)));
    if (size === want) return slot; release(); texture = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.DEPTH_COMPONENT24, want, want, 1, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    for (const [key, value] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) {
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, key, value);
    }
    framebuffer = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer); gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, texture, 0, 0);
    gl.drawBuffers([gl.NONE]); gl.readBuffer(gl.NONE); gl.bindFramebuffer(gl.FRAMEBUFFER, null); slot.depthTexture = texture; size = want; return slot;
  }
  function beginTile(tile: any) {
    gl.enable(gl.SCISSOR_TEST); gl.scissor(tile.x, tile.y, tile.size, tile.size); const key = tile.x + ":" + tile.y + ":" + tile.size; let record = tiles.get(key);
    if (!record) tiles.set(key, record = { framebuffer, size: tile.size, x: tile.x, y: tile.y, cascadeIndex: 0 }); return record;
  }
  // render plans the lights' tiles, draws them through draw(record, matrix) and
  // uploads the block.
  function render(lights: any[], bundle: any, maxMapPixels: number, frame: any, draw: (record: any, matrix: any) => void) {
    const plan = sceneWebGLPlanShadowAtlas(lights, bundle.shadowAtlasSize || 4096, bundle.shadowAtlasMaxPixels || 0, maxMapPixels, frame);
    ensure(plan.atlasSize);
    // Tiles that move draw over other tiles' places, so no hash holds after it.
    const next = plan.tiles.map((tile: any) => tile.x + ":" + tile.y + ":" + tile.size).join(); if (next !== layout) tiles.clear(); layout = next;
    for (const tile of plan.tiles) {
      if (tile.matrix) draw(beginTile(tile), tile.matrix);
    }
    gl.disable(gl.SCISSOR_TEST); window.__gosx_scene3d_shadows_api.sceneShadowAtlasPack(plan, block); upload(); return slot;
  }
  function upload() {
    gl.bindBuffer(gl.UNIFORM_BUFFER, buffer()); gl.bufferSubData(gl.UNIFORM_BUFFER, 0, new Uint8Array(block));
  }
  // clear empties the block, so no light reads a texture that is gone.
  function clear() {
    if (!size) return; release(); new Uint8Array(block).fill(0); upload();
  }
  return { ensure, beginTile, render, clear, release };
}

// The WebGL2 renderer draws the atlas through this.
if (typeof window !== "undefined") {
  Object.assign(window.__gosx_scene3d_shadows_api, { createSceneWebGLShadowAtlasHelper });
}
