// Screen-space effects of the WebGL2 renderer: horizon-based ambient occlusion
// (scene.SSAO, scene.GTAO), screen-space reflections (scene.SSR), weighted
// blended transparency (scene.WBOIT) and lens glare (OpticsConfig.Glare).
//
// This chunk (bootstrap-feature-scene3d-screen-fx.js) loads only for a scene
// that declares one of them; the mount fetches it with the renderer chunk. It
// publishes window.__gosx_scene3d_screen_fx_api. The renderer calls it through
// small hooks; until it loads, SSAO draws the plain pass and the rest draws
// nothing. screen-fx-gl.ts holds the post passes and screen-fx-mesh-gl.ts the
// parts that draw with the scene's own mesh programs.
(() => {
  const w = window as any;
  if (w.__gosx_scene3d_screen_fx_api) return;

  // One pass object per chain slot, rebuilt when the slot's effect kind changes;
  // depthfx.ts keys the same state object the same way.
  function slot(state: any, kind: string, index: number): any {
    let entry = state[index];
    if (!entry || entry.kind !== kind) {
      if (entry && entry.pass) entry.pass.dispose();
      entry = state[index] = { kind, pass: api.webgl[kind](state) };
    }
    return entry.pass;
  }

  // WebGL2 hook, the depthfx.ts contract: draw inputTex into targetFBO and
  // return what the chain continues from. A null result means the pass drew to
  // the default framebuffer.
  function webglRun(state: any, effect: any, index: number, inputTex: any, targetFBO: any, width: number, height: number, depthTex: any, frame: any): any {
    const pass = slot(state, effect.kind, index);
    if (!depthTex || !pass.apply(effect, inputTex, targetFBO, width, height, depthTex, frame || {})) return inputTex;
    api.stats[effect.kind] = (api.stats[effect.kind] || 0) + 1;
    return targetFBO ? targetFBO.colorTex : null;
  }

  // dispose releases the slots of this chunk only; depthfx.ts releases its own.
  function dispose(state: any): void {
    for (const key of Object.keys(state)) {
      const entry = state[key];
      if (entry && entry.pass && api.webgl[entry.kind]) { entry.pass.dispose(); delete state[key]; }
    }
    api.release?.(state.gl);
  }

  // Lens glare spreads scene light, so it runs before the tone curve. A scene
  // with no post effects is tone mapped by its mesh shaders; glare moves them to
  // linear light, so the chain takes the tone curve over.
  function chain(authored: any[], environment: any): any[] {
    const optics = environment && environment.optics;
    if (optics?.glare !== true || optics.enabled !== true) return authored;
    const effects = authored.length ? authored : [{ kind: "toneMapping", mode: environment.toneMapping || "aces", exposure: Number(environment.exposure) || 1, implicit: true }];
    let at = effects.findIndex((e: any) => e && (e.kind === "toneMapping" || e.agx));
    if (at < 0) at = effects.length;
    return effects.slice(0, at).concat({ kind: "glare", glare: optics }, effects.slice(at));
  }

  const api: any = {
    version: 1,
    handles: (kind: string): boolean => Boolean(api.webgl[kind]),
    webglRun, dispose, chain,
    // Frames each pass drew, for tests and diagnostics.
    stats: {} as Record<string, number>,
    webgl: {} as Record<string, any>,
  };
  w.__gosx_scene3d_screen_fx_api = api;
})();
