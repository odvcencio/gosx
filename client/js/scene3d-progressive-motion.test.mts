// A progressive model shows its preview file first and its full file once that
// has loaded. That has to hold while the scene goes on: live commands move
// models, the motion chunk compares the scene before and after every command
// batch, batches wait while that chunk loads, and other models come and go.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { buildMinimalGLBBytes, createContext, FakeElement, flushAsyncWork, installManualRAF, runScript } = require("./runtime-test-harness.ts");
const { readBuilt } = require("./built-runtime.ts");

type FetchHandler = import("./runtime-test-harness.ts").FetchHandler;
type FetchAnswer = import("./runtime-test-harness.ts").FetchAnswer;
type Page = "split" | "full";
interface Command { kind: number; objectId?: string; data: object }
interface HydrationAPI { hydrateGeneration(state: unknown, generation: number, models: { src: string }[], counts: unknown): Promise<object> }

const PAGES: Page[] = ["split", "full"];
const CHUNKS = ["webgl", "gltf", "model-hydration", "motion"];
const chunkURL = (key: string) => `/gosx/bootstrap-feature-scene3d-${key}.js`;
const ENTER = { transition: { in: { duration: 100 } }, inState: { opacity: 0 } };
const LEAVE = { transition: { out: { duration: 100 } }, outState: { opacity: 0 } };

const hero = (extra: object = {}) => ({
  id: "hero", src: "/preview.glb", progressive: true, previewSrc: "/preview.glb", fullSrc: "/full.glb", ...extra,
});
const second = { ...hero(), id: "second", fullSrc: "/other.glb" };
const other = (extra: object = {}) => ({ id: "other", src: "/other.glb", ...extra });
const setModels = (...models: object[]): Command => ({ kind: 10, data: { models } });
// A move of a rigid model that is in place changes only a matrix. One that is still loading, or that is
// static, loads all models of the scene again. The second command makes that load end later than the one before.
const move = (id: string): Command => ({ kind: 2, objectId: id, data: { x: 3 } });
const addCrowd: Command = { kind: 11, data: { instancedGLBMeshes: [{ id: "crowd", src: "/crowd.glb", instances: [{ id: "one" }] }] } };
const createBox = (extra: object = {}): Command => ({ kind: 0, objectId: "new", data: { geometry: "box", props: { id: "new", kind: "box", width: 1, height: 1, depth: 1, ...extra } } });

// gate returns a route that answers when the test opens it, or fails when the page aborts it.
function gate(answer: FetchAnswer, abortable = true) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  const route: FetchHandler = async (_url, init) => {
    self.requests += 1;
    await new Promise<void>((resolve, reject) => {
      if (abortable) init?.signal?.addEventListener("abort", () => { self.aborted = true; reject(new Error("aborted")); });
      opened.then(resolve);
    });
    return answer;
  };
  const self = { requests: 0, aborted: false, route, open };
  return self;
}

// The same triangle under several names. Its first corner is at x 0, and its y tells which file a mesh is from.
const FILES = ["/preview.glb", "/full.glb", "/other.glb", "/slow.glb", "/crowd.glb"];
function glb(name: string): { bytes: Buffer } {
  const bytes = Buffer.from(buildMinimalGLBBytes()), corner = bytes.length - 80;
  assert.equal(bytes.readFloatLE(corner + 4), 0.75);
  bytes.writeFloatLE(FILES.indexOf(name), corner + 4);
  return { bytes };
}

// openScene mounts a scene with a box and these models the way a page does. A
// model with the broken file loads, but can't be put in the scene.
async function openScene(page: Page, { box = {}, models = [], routes = {}, broken = "" }: { box?: object; models?: object[]; routes?: Record<string, unknown>; broken?: string } = {}) {
  const mount = new FakeElement("div", null);
  mount.id = "scene-progressive-motion";
  const env = createContext({
    elements: [mount],
    enableWebGL2: true,
    disableCanvas2D: true,
    prefersReducedMotion: false,
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: readBuilt("bootstrap-feature-engines.js") },
      ...Object.fromEntries(CHUNKS.map((key) => [chunkURL(key), { text: readBuilt(`bootstrap-feature-scene3d-${key}.js`) }])),
      ...Object.fromEntries(FILES.map((name) => [name, glb(name)])),
      ...routes,
    },
    manifest: { engines: [{ id: "progressive-motion", component: "GoSXScene3D", kind: "surface", mountId: mount.id, props: {
      width: 320, height: 180, preferWebGL: true, adaptiveQuality: false, camera: { z: 6 },
      scene: { objects: [{ id: "box", kind: "box", width: 1, height: 1, depth: 1, ...box }], lights: [{ id: "sun", kind: "directional", intensity: 1 }], models },
    } }] },
  });
  // The page's own script tag names the chunks that the scene can ask for.
  const tag = env.document.createElement("script");
  tag.setAttribute("data-gosx-script", page === "full" ? "bootstrap" : "feature-scene3d");
  for (const key of CHUNKS) tag.setAttribute(`data-gosx-scene3d-${key}-url`, chunkURL(key));
  env.document.head.appendChild(tag);
  if (broken) {
    let factory: { create(...args: unknown[]): HydrationAPI };
    Object.defineProperty(env.context, "__gosx_scene3d_model_hydration_api", {
      get: () => factory,
      set: ({ create }: typeof factory) => {
        factory = { create: (...args) => {
          const api = create(...args);
          return { ...api, hydrateGeneration: async (state, generation, list, counts) => list.some((model) => model.src === broken)
            ? { generation, outcome: "failed", committed: false, stale: false, failureStage: "object" }
            : api.hydrateGeneration(state, generation, list, counts) };
        } };
      },
    });
  }
  const raf = installManualRAF(env.context);
  let now = 0, revision = 0;
  const draw = async (frames = 30) => {
    for (let frame = 0; frame < frames; frame += 1) {
      await flushAsyncWork();
      raf.flush(now += 16);
    }
    await flushAsyncWork();
  };
  for (const name of page === "full" ? ["bootstrap.js"] : ["bootstrap-runtime.js", "bootstrap-feature-scene3d.js"]) runScript(readBuilt(name), env.context, name, tag);
  const state = () => mount.__gosxScene3DState!;
  const meshOf = (id: string) => Array.from(state().objects.values()).find((object) => object.id.startsWith(id + "/"));
  // Where the first corner of a model's mesh is drawn. A rigid model keeps its place in a matrix.
  const corner = (id: string) => {
    const mesh = meshOf(id), positions = mesh?.vertices?.positions;
    return positions ? { x: positions[0]! + (mesh?.parentMatrix?.[12] || 0), y: positions[1]! } : null;
  };
  return {
    draw, state, meshOf,
    dispose: () => mount.__gosxScene3DHandle!.dispose(),
    // Counts the events with this name and status from now on.
    count: (name: string, status: string) => {
      const found = { events: 0 };
      mount.addEventListener("gosx:scene3d:" + name, (event: { detail: { status: string } }) => { if (event.detail.status === status) found.events += 1; });
      return found;
    },
    placeOf: (id: string) => corner(id)?.x,
    send: (...commands: Command[]) => mount.dispatchEvent(new env.context.CustomEvent("gosx:scene3d:commands", { detail: { revision: ++revision, commands } })),
    // As the program of an engine sends its commands.
    apply: (...commands: Command[]) => env.context.__gosx_scene3d_api.applySceneCommands(state(), commands),
    // once runs a function right after the page reports this status for the first time, or in the listener itself.
    once: (status: string, run: () => void, inListener = false) => {
      let seen = false;
      mount.addEventListener("gosx:scene3d:progressive-model", (event: { detail: { status: string } }) => {
        if (seen || event.detail.status !== status) return;
        seen = true;
        if (inListener) run(); else queueMicrotask(run);
      });
    },
    failure: () => mount.getAttribute("data-gosx-scene3d-progressive-model-error"),
    result: () => ({
      motion: Boolean(env.context.__gosx_scene3d_motion_api),
      status: mount.getAttribute("data-gosx-scene3d-progressive-model-status"),
      // The files that the meshes are from, not the ones that the records name.
      shown: state().models.map((model) => FILES[corner(model.id)?.y ?? -1]),
      errors: env.consoleLogs.error,
    }),
  };
}

const settled = { motion: true, status: "full-settled", shown: ["/full.glb"], errors: [] };

for (const page of PAGES) {
  test(`a progressive model settles on its full file in a still scene (${page})`, async () => {
    const scene = await openScene(page, { models: [hero()] });
    await scene.draw();
    // bootstrap.js has the motion code from the start.
    assert.deepEqual(scene.result(), { ...settled, motion: page === "full" });
  });

  test(`a progressive model settles on its full file beside a record with a transition (${page})`, async () => {
    const scene = await openScene(page, { box: ENTER, models: [hero()] });
    await scene.draw();
    assert.deepEqual(scene.result(), settled);
  });

  test(`a progressive model from a live command settles on its full file beside a record with a transition (${page})`, async () => {
    const scene = await openScene(page, { box: ENTER });
    await scene.draw();
    scene.send(setModels(hero()));
    await scene.draw();
    assert.deepEqual(scene.result(), settled);
  });

  // Here the command itself asks for the motion chunk, and waits for it on a split page.
  test(`a progressive model with a transition of its own settles on its full file (${page})`, async () => {
    const scene = await openScene(page);
    await scene.draw();
    scene.send(setModels(hero(ENTER)));
    await scene.draw();
    assert.deepEqual(scene.result(), settled);
  });

  test(`a progressive model settles on its full file while another model leaves with an exit transition (${page})`, async () => {
    const scene = await openScene(page, { models: [hero(), other(LEAVE)] });
    await scene.draw();
    assert.deepEqual(scene.result().shown, ["/full.glb", "/other.glb"]);
    scene.send(setModels(hero()));
    await scene.draw(4);
    assert.deepEqual(scene.result(), { ...settled, shown: ["/full.glb", "/other.glb"] }, "the other model is still leaving");
    await scene.draw();
    assert.deepEqual(scene.result(), settled);
  });

  test(`a model whose exit ends while the next models load is gone for good (${page})`, async () => {
    const slow = gate(glb("/slow.glb"));
    const scene = await openScene(page, { models: [hero(), other(LEAVE)], routes: { "/slow.glb": slow.route } });
    await scene.draw();
    scene.send(setModels(hero()));
    await scene.draw(2);
    scene.send(setModels(hero(), { id: "slow", src: "/slow.glb" }));
    await scene.draw();
    slow.open();
    await scene.draw();
    assert.deepEqual(scene.result(), { ...settled, shown: ["/full.glb", "/slow.glb"] });
  });

  test(`a model that comes back during its exit ends as it was (${page})`, async () => {
    const scene = await openScene(page, { models: [hero(), other(LEAVE)] });
    await scene.draw();
    scene.send(setModels(hero()));
    await scene.draw(3);
    scene.send(setModels(hero(), other(LEAVE)));
    await scene.draw(60);
    assert.deepEqual(scene.result().shown, ["/full.glb", "/other.glb"]);
    assert.equal(scene.meshOf("other")?.opacity, 1);
  });

  for (const [kind, extra] of [["rigid", {}], ["static", { static: true }]] as const) {
    for (const when of ["the preview loads", "the full file loads", "the full file takes over"]) {
      test(`a ${kind} progressive model that a command moves while ${when} settles on its full file at the new place (${page})`, async () => {
        const late = when === "the preview loads" ? "/preview.glb" : when === "the full file loads" ? "/full.glb" : "";
        const first = gate(glb(late || "/full.glb")), crowd = gate(glb("/crowd.glb"));
        const scene = await openScene(page, { models: [hero(extra)], routes: { "/crowd.glb": crowd.route, ...(late ? { [late]: first.route } : {}) } });
        const command = () => scene.send(move("hero"), addCrowd);
        if (late) { await scene.draw(); command(); } else scene.once("swap-issued", command);
        first.open();
        await scene.draw(5);
        crowd.open();
        await scene.draw();
        assert.deepEqual(scene.result(), { ...settled, motion: page === "full" });
        assert.equal(scene.placeOf("hero"), 3);
      });
    }
  }

  test(`a progressive model settles on its full file if another model moves while it loads (${page})`, async () => {
    const full = gate(glb("/full.glb"));
    const scene = await openScene(page, { models: [hero(), other({ static: true })], routes: { "/full.glb": full.route } });
    await scene.draw();
    scene.send(move("other"));
    await scene.draw();
    full.open();
    await scene.draw();
    assert.deepEqual(scene.result(), { ...settled, motion: page === "full", shown: ["/full.glb", "/other.glb"] });
  });

  test(`a move from the listener of the swap isn't lost (${page})`, async () => {
    const scene = await openScene(page, { models: [hero()] });
    scene.once("swap-issued", () => scene.send(move("hero")), true);
    await scene.draw();
    assert.deepEqual(scene.result(), { ...settled, motion: page === "full" });
    assert.equal(scene.placeOf("hero"), 3);
  });

  for (const [kind, extra] of [["rigid", {}], ["mirrored", { scaleX: -1 }]] as const) {
    test(`SetModels while the full file of a ${kind} model loads doesn't start that download again (${page})`, async () => {
      const full = gate(glb("/full.glb"));
      const scene = await openScene(page, { models: [hero(extra)], routes: { "/full.glb": full.route } });
      await scene.draw();
      const failed = scene.count("model-status", "error");
      for (let x = 1; x < 6; x += 1) {
        scene.send(setModels(hero({ ...extra, x })));
        await scene.draw(3);
      }
      full.open();
      await scene.draw();
      assert.deepEqual(scene.result(), { ...settled, motion: page === "full" });
      assert.equal(scene.placeOf("hero"), 5);
      assert.deepEqual({ requests: full.requests, failed: failed.events }, { requests: 1, failed: 0 });
    });
  }

  for (const [what, next] of [["without the model", []], ["with another full file", [hero({ fullSrc: "/other.glb" })]], ["with the model on its preview", [hero({ progressive: false })]], ["with morph weights", [hero({ morphWeights: { smile: 1 } })]], ["with a preview that takes long", [hero({ src: "/slow.glb", previewSrc: "/slow.glb", fullSrc: "/other.glb" })]]] as const) {
    test(`SetModels ${what} ends the download of the full file (${page})`, async () => {
      const full = gate(glb("/full.glb"));
      const scene = await openScene(page, { models: [hero()], routes: { "/full.glb": full.route, "/slow.glb": gate(glb("/slow.glb")).route } });
      await scene.draw();
      const failed = scene.count("model-status", "error");
      scene.send(setModels(...next));
      await scene.draw();
      assert.deepEqual({ aborted: full.aborted, failed: failed.events }, { aborted: true, failed: 0 });
    });
  }

  test(`four full files that take long don't hold up a model that a command brings (${page})`, async () => {
    const full = gate(glb("/full.glb")), names = ["/1.glb", "/2.glb", "/3.glb", "/4.glb"];
    const heroes = names.map((name) => hero({ id: "hero" + name[1], fullSrc: name }));
    const scene = await openScene(page, { models: heroes, routes: Object.fromEntries(names.map((name) => [name, full.route])) });
    await scene.draw();
    scene.send(setModels(...heroes.map((model) => ({ ...model, x: 5 })), other()));
    await scene.draw();
    assert.deepEqual([full.requests, scene.placeOf("hero1"), scene.placeOf("other")], [4, 5, 0]);
    full.open();
    await scene.draw();
    assert.equal(scene.result().status, "full-settled");
    assert.deepEqual(scene.result().shown, [...names.map(() => "/full.glb"), "/other.glb"]);
  });

  test(`a scene that goes ends the download of the full file (${page})`, async () => {
    const full = gate(glb("/full.glb"));
    const scene = await openScene(page, { models: [hero()], routes: { "/full.glb": full.route } });
    await scene.draw();
    assert.deepEqual({ requests: full.requests, aborted: full.aborted }, { requests: 1, aborted: false });
    scene.dispose();
    await scene.draw(5);
    assert.equal(full.aborted, true);
  });

  test(`a progressive model that leaves gets no full file, and holds up no other (${page})`, async () => {
    const preview = gate(glb("/preview.glb")), full = gate(glb("/full.glb"));
    const scene = await openScene(page, { models: [hero(LEAVE), second], routes: { "/preview.glb": preview.route, "/full.glb": full.route } });
    await scene.draw();
    scene.send(setModels(second));
    preview.open();
    await scene.draw(60);
    assert.deepEqual(scene.result(), { ...settled, shown: ["/other.glb"] });
    assert.equal(full.requests, 0);
  });

  test(`a model that a command moves or patches during its exit leaves for good (${page})`, async () => {
    for (const command of [move("other"), { kind: 16, data: { models: [{ id: "other", scaleX: 2 }] } }]) {
      const scene = await openScene(page, { models: [hero(), other(LEAVE)] });
      await scene.draw();
      scene.send(setModels(hero()));
      await scene.draw(3);
      scene.send(command);
      await scene.draw();
      assert.deepEqual(scene.result(), settled);
      assert.equal(scene.meshOf("other"), undefined);
    }
  });

  test(`a model on its full file has the same mesh as one that had this file from the start (${page})`, async () => {
    const looks = { color: "#ff0000", opacity: 0.5, roughness: 0.2, metalness: 0.7, emissive: 0.4, blendMode: "alpha", castShadow: true, rotationY: 1, scaleX: 2 };
    const swapped = await openScene(page, { models: [hero(looks)] });
    const direct = await openScene(page, { models: [{ id: "hero", src: "/full.glb", ...looks }] });
    await swapped.draw();
    await direct.draw();
    assert.equal(swapped.result().status, "full-settled");
    const mesh = (scene: typeof direct) => JSON.parse(JSON.stringify(scene.meshOf("hero"), (key, value) =>
      key.startsWith("_") ? undefined : ArrayBuffer.isView(value) ? Array.from(value as Float32Array) : value));
    assert.equal(mesh(direct).color, "#ff0000");
    assert.deepEqual(mesh(swapped), mesh(direct));
  });

  test(`a model that a listener replaces isn't reported any more (${page})`, async () => {
    const scene = await openScene(page, { models: [hero(), second] });
    const ready = scene.count("progressive-model", "preview-ready");
    scene.once("preview-ready", () => scene.send(setModels(other())), true);
    await scene.draw();
    assert.equal(ready.events, 1);
    assert.deepEqual(scene.result().shown, ["/other.glb"]);
  });

  test(`models that a command brings before the first ones have loaded settle on their full file (${page})`, async () => {
    const slow = gate(glb("/slow.glb"));
    const scene = await openScene(page, { models: [hero({ src: "/slow.glb", previewSrc: "/slow.glb" })], routes: { "/slow.glb": slow.route } });
    await scene.draw(5);
    scene.send(setModels(hero()));
    await scene.draw(5);
    slow.open();
    await scene.draw();
    assert.deepEqual(scene.result(), { ...settled, motion: page === "full" });
  });

  test(`the first models of a scene that load late don't start the ones of a command again (${page})`, async () => {
    // An abort doesn't end this load, as when the file is there and gets read.
    const slow = gate(glb("/slow.glb"), false), full = gate(glb("/full.glb"));
    const scene = await openScene(page, { models: [other({ src: "/slow.glb" })], routes: { "/slow.glb": slow.route, "/full.glb": full.route } });
    await scene.draw(5);
    const ready = scene.count("progressive-model", "preview-ready");
    scene.send(setModels(hero()));
    await scene.draw();
    slow.open();
    await scene.draw(5);
    full.open();
    await scene.draw();
    assert.deepEqual(scene.result(), { ...settled, motion: page === "full" });
    assert.deepEqual({ ready: ready.events, requests: full.requests }, { ready: 1, requests: 1 });
  });

  test(`a full file that fails leaves the preview at its new place (${page})`, async () => {
    const full = gate({ ok: false, status: 404, text: "" });
    const scene = await openScene(page, { models: [hero({ static: true })], routes: { "/full.glb": full.route } });
    await scene.draw();
    scene.send(move("hero"));
    full.open();
    await scene.draw();
    assert.equal(scene.result().status, "full-preload-failed");
    assert.deepEqual(scene.result().shown, ["/preview.glb"]);
    assert.equal(scene.placeOf("hero"), 3);
    assert.ok(scene.meshOf("hero"));
  });

  test(`a model that takes the place of a progressive one with its id keeps its own file (${page})`, async () => {
    const full = gate(glb("/full.glb"));
    const scene = await openScene(page, { models: [hero(), second], routes: { "/full.glb": full.route } });
    await scene.draw();
    scene.apply(setModels(other({ id: "hero" }), second));
    full.open();
    await scene.draw();
    assert.deepEqual(scene.result().shown, ["/other.glb", "/other.glb"]);
  });

  test(`models that a command brings while the full file takes over stay (${page})`, async () => {
    const scene = await openScene(page, { box: ENTER, models: [hero()] });
    scene.once("swap-issued", () => scene.send(setModels(other())));
    await scene.draw();
    assert.deepEqual(scene.result().shown, ["/other.glb"]);
  });

  test(`a model whose preview file is missing still gets its full file (${page})`, async () => {
    const scene = await openScene(page, { models: [hero()], routes: { "/preview.glb": { ok: false, status: 404, text: "" } } });
    await scene.draw();
    assert.deepEqual(scene.result(), { ...settled, motion: page === "full" });
  });

  test(`a preview that can't be put in the scene doesn't start the full file (${page})`, async () => {
    const scene = await openScene(page, { models: [hero()], broken: "/preview.glb" });
    await scene.draw();
    assert.equal(scene.result().status, null);
    assert.deepEqual(scene.result().shown, [undefined]);
  });

  test(`a full file that can't be put in the scene brings the preview back and says why (${page})`, async () => {
    const scene = await openScene(page, { box: ENTER, models: [hero({ scaleX: -1 })], broken: "/full.glb" });
    await scene.draw();
    assert.equal(scene.result().status, "full-preload-failed");
    assert.equal(scene.failure(), "object");
    assert.deepEqual(scene.result().shown, ["/preview.glb"]);
    // A move loads this model again, which only works with the preview.
    scene.send(move("hero"));
    await scene.draw();
    assert.equal(scene.placeOf("hero"), 3);
  });

  test(`models that a command brings while the full file takes over aren't reported as its failure (${page})`, async () => {
    const scene = await openScene(page, { models: [hero()], broken: "/other.glb" });
    scene.once("swap-issued", () => scene.send(setModels(other())));
    await scene.draw();
    assert.equal(scene.result().status, "swap-issued");
    assert.equal(scene.state().models[0]!.id, "other");
  });
}

test("the full file waits for commands that wait for the motion chunk", async () => {
  const motion = gate({ text: readBuilt("bootstrap-feature-scene3d-motion.js") }), full = gate(glb("/full.glb"));
  const scene = await openScene("split", { models: [hero()], routes: { [chunkURL("motion")]: motion.route, "/full.glb": full.route } });
  await scene.draw();
  scene.send(createBox(ENTER));
  full.open();
  await scene.draw();
  assert.deepEqual(scene.result(), { ...settled, motion: false, status: "preview-ready", shown: ["/preview.glb"] });
  motion.open();
  await scene.draw();
  assert.deepEqual(scene.result(), settled);
  assert.ok(scene.state().objects.has("new"));
});

test("a move that a listener of the swap sends behind a command which waits for the motion chunk isn't lost", async () => {
  const scene = await openScene("split", { models: [hero()] });
  scene.once("swap-issued", () => scene.send(createBox(ENTER), move("hero")), true);
  await scene.draw();
  assert.deepEqual(scene.result(), settled);
  assert.equal(scene.placeOf("hero"), 3);
});

test("a later command that waits for the motion chunk wins over an earlier progressive model", async () => {
  const motion = gate({ text: readBuilt("bootstrap-feature-scene3d-motion.js") }), preview = gate(glb("/preview.glb"));
  const scene = await openScene("split", { routes: { [chunkURL("motion")]: motion.route, "/preview.glb": preview.route } });
  await scene.draw();
  scene.send(setModels(hero()));
  scene.send(setModels(other(ENTER)));
  preview.open();
  await scene.draw();
  motion.open();
  await scene.draw();
  assert.deepEqual(scene.result().shown, ["/other.glb"]);
});

test("a progressive model with a transition settles on its full file without the motion chunk", async () => {
  const scene = await openScene("split", { models: [hero(ENTER)], routes: { [chunkURL("motion")]: { ok: false, status: 404, text: "" } } });
  await scene.draw();
  const { motion, status, shown } = scene.result();
  assert.deepEqual({ motion, status, shown }, { motion: false, status: "full-settled", shown: ["/full.glb"] });
});

test("a batch that fails while it waits for the motion chunk doesn't hold back later ones", async () => {
  const motion = gate({ text: readBuilt("bootstrap-feature-scene3d-motion.js") });
  const scene = await openScene("split", { routes: { [chunkURL("motion")]: motion.route } });
  await scene.draw();
  const failures: string[] = [], listeners = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (reason) => failures.push(String(reason)));
  try {
    // The page has no hierarchy chunk, which this second command needs.
    scene.send(createBox(ENTER), { kind: 15, data: { groups: [{ id: "group", parentNode: "missing" }] } });
    for (const x of [7, 8]) {
      scene.send({ kind: 2, objectId: "box", data: { x } });
      motion.open();
      await scene.draw();
      assert.equal(scene.state().objects.get("box")!.x, x);
    }
  } finally {
    process.removeAllListeners("unhandledRejection");
    for (const listener of listeners) process.on("unhandledRejection", listener);
  }
  assert.equal(failures.length, 1);
  assert.match(failures[0], /hierarchy/);
});
