// Exercise the real browser runtimes on a fresh, same-origin document. Keep
// WASM in the page's realm so it is counted with that page's JS and GPU usage.
async function startGo(page, url, standard = false) {
  await page.addScriptTag({ url: standard ? "/wasm_exec.js" : "/wasm_exec_tiny.js" });
  await page.evaluate(async ({ url, standard }) => {
    const Go = standard ? window.__gosx_standard_go_wasm_ctor : window.Go;
    const go = new Go();
    const { instance } = await WebAssembly.instantiateStreaming(fetch(url), go.importObject);
    // Go notifies its host once. Do not remount an existing scene when adding
    // the shared engine alongside its JS renderer.
    const ready = window.__gosx_runtime_ready;
    let timeout;
    try {
      const started = new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(url + " did not start")), 15000);
        if (!standard) {
          window.__gosx_runtime_ready = resolve;
          return;
        }
        // The docs smoke solver normally posts to its worker owner. Consume
        // responses here without sending them back to its own onmessage.
        window.framesSolved = 0;
        window.postMessage = message => {
          if (message.ready) resolve();
          if (message.error) throw new Error("Smoke solver failed");
          if (message.density6) window.framesSolved++;
        };
      });
      const exited = go.run(instance).then(() => { throw new Error(url + " exited before readiness"); });
      await Promise.race([started, exited]);
    } finally {
      clearTimeout(timeout);
      window.__gosx_runtime_ready = ready;
    }
  }, { url, standard });
}

export async function loadShared(page) {
  await startGo(page, "/engine.wasm");
  await page.evaluate(() => {
    // Same program format as TestRuntimeHydrateTickAndDisposeEngine. The
    // signal read (op 5) and float literal (op 2) drive the box's x position.
    const program = {
      name: "MemoryBox",
      engineNodes: [{ kind: "mesh", geometry: "box", material: "flat", props: { x: 0 } }],
      exprs: [{ op: 5, value: "$scene.x", type: 2 }, { op: 2, value: "0", type: 2 }],
      signals: [{ name: "$scene.x", type: 2, init: 1 }],
    };
    const commands = window.__gosx_hydrate_engine("box", program.name, "{}", JSON.stringify(program), "json");
    if (!JSON.parse(commands).some(cmd => cmd.kind === 0)) throw new Error("Shared engine did not mount");
  });
}

async function bootstrap(page, manifest) {
  await page.addScriptTag({ url: "/host-compat.js" });
  if (manifest) {
    await page.evaluate(data => {
      const tag = document.createElement("script");
      tag.id = "gosx-manifest";
      tag.type = "application/json";
      tag.textContent = JSON.stringify(data);
      document.head.append(tag);
    }, manifest);
  }
  await page.addScriptTag({ url: manifest ? "/bootstrap.js" : "/bootstrap-lite.js" });
  await page.waitForFunction(() => window.__gosx?.ready);
}

async function setup(page, name) {
  switch (name) {
    case "static":
    case "enhanced":
      await page.evaluate(() => {
        document.body.innerHTML = "<article><h1>Contents</h1><details><summary>Open</summary><p>Details</p></details></article>";
      });
      if (name === "enhanced") await bootstrap(page);
      return;
    case "island":
      await page.evaluate(() => {
        document.body.innerHTML = '<div id="counter" data-gosx-island><button data-gosx-on-click="increment">Island count: 2</button></div>';
      });
      await bootstrap(page, { islands: [{
        id: "counter", component: "LiveCounter", props: { Initial: 2 },
        programRef: "/counter.wasm", programFormat: "aot",
      }] });
      await page.waitForSelector('[data-gosx-hydrate-state="hydrated"]');
      return;
    case "preview":
      await page.evaluate(() => {
        window.__gosx_preview_trusted_relays = [{ prefix: "$preview.", allowedOrigin: location.origin }];
        history.replaceState(null, "", "?gosx-preview=1&gosx-preview-origin=" + encodeURIComponent(location.origin));
      });
      await page.addScriptTag({ url: "/relay.js" });
      await startGo(page, "/core.wasm");
      await bootstrap(page, { preview: true, runtime: { path: "/core.wasm" } });
      return;
    case "engine/shared":
      return loadShared(page);
    case "go-wasm":
      await startGo(page, "/worker.wasm", true);
      await page.waitForFunction(() => window.framesSolved > 0);
      return;
    case "video":
      await startGo(page, "/engine.wasm");
      await page.evaluate(() => { document.body.innerHTML = '<div id="player"><video muted playsinline></video></div>'; });
      await bootstrap(page, { runtime: { path: "/engine.wasm" }, engines: [{
        id: "player", mountId: "player", component: "GoSXVideo", kind: "video", props: { muted: true },
      }] });
      await page.waitForFunction(() => window.__gosx.engines.get("player")?.handle?.video);
      await page.evaluate(async () => {
        // A local stream makes the managed player independent of media servers.
        const video = document.querySelector("video");
        video.muted = true;
        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = 360;
        window.videoSource = canvas.getContext("2d");
        video.srcObject = canvas.captureStream(0);
        window.videoSource.fillRect(0, 0, 640, 360);
        video.srcObject.getVideoTracks()[0].requestFrame();
        await video.play();
      });
      return;
    default:
      throw new Error("Unknown page type " + name);
  }
}

export async function exercisePage(page, name, sample) {
  await setup(page, name);
  await sample();
  for (let i = 1; i <= 6; ++i) {
    await page.evaluate(async ({ name, i }) => {
      if (name === "static" || name === "enhanced") {
        if (name === "enhanced") window.__gosx_dispose_page();
        document.querySelector("summary").click();
        if (name === "enhanced") window.__gosx_bootstrap_page();
      } else if (name === "island") {
        document.querySelector("button").click();
      } else if (name === "preview") {
        window.__gosx_set_shared_signal("$preview.step", String(i));
        if (window.__gosx_get_shared_signal("$preview.step") !== String(i)) throw new Error("Preview signal missed");
      } else if (name === "engine/shared") {
        window.__gosx_set_input_batch(JSON.stringify({ "$scene.x": i }));
        const commands = JSON.parse(window.__gosx_tick_engine("box"));
        if (!commands.some(cmd => cmd.kind === 2)) throw new Error("Missing transform");
      } else if (name === "go-wasm") {
        window.previousFrame = window.framesSolved;
        window.onmessage({ data: { reset: i % 2 === 0, lift: 1 + i / 50 } });
      } else if (name === "video") {
        const video = document.querySelector("video");
        video.requestVideoFrameCallback(() => { window.presented = i; });
        window.videoSource.fillStyle = i % 2 ? "blue" : "red";
        window.videoSource.fillRect(0, 0, 640, 360);
        video.srcObject.getVideoTracks()[0].requestFrame();
      }
      await new Promise(resolve => requestAnimationFrame(resolve));
    }, { name, i });
    if (name === "island") await page.waitForFunction(n => document.querySelector("button").textContent.trim().endsWith(String(n)), i + 2);
    if (name === "go-wasm") await page.waitForFunction(() => window.framesSolved > window.previousFrame);
    if (name === "video") await page.waitForFunction(n => window.presented === n, i);
    await sample();
  }
}
