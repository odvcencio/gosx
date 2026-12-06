import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { readBuilt } from "./built-runtime.mts";
import {
  appendManagedHead, bootstrapFeatureEnginesSource, bootstrapRuntimeSource, bootstrapSource,
  createContext, FakeElement, flushAsyncWork, hostCompatibilityBundle, runScript,
  VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT,
} from "./runtime-test-harness.ts";

const lazyVideoPath = "/runtime/bootstrap-feature-video.2a5d.js";
const lazyHLSPath = "/runtime/hls.18c9.js";
const integrity = "sha384-test-video-integrity";
const nonce = "test-video-nonce";
const playerScript = readBuilt("bootstrap-feature-video.js");

function lazyVideoFixture(mode, options = {}) {
  const mount = new FakeElement("div", null);
  mount.id = "lazy-video";
  const fallback = new FakeElement("video", null);
  fallback.id = "server-video";
  if (options.native) fallback.setCanPlayType("application/vnd.apple.mpegurl", "probably");
  mount.appendChild(fallback);
  const env = createContext({
    elements: [mount],
    hostCompatibility: false,
    manifest: { engines: [{
      id: "lazy-video", component: "GoSXVideo", kind: "video", mountId: mount.id,
      props: { src: options.hls ? "/video/live.m3u8" : "/video/clip.mp4" },
    }] },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      [lazyHLSPath]: { text: VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT },
    },
  });
  const contract = env.document.createElement("script");
  contract.id = "gosx-document";
  contract.setAttribute("type", "application/json");
  contract.setAttribute("data-gosx-document-contract", "");
  contract.setAttribute("nonce", nonce);
  contract.textContent = JSON.stringify({
    version: 1, page: { id: "video", path: "/", title: "Video", status: 200 },
    enhancement: { bootstrap: true },
    assets: {
      bootstrapMode: mode === "selective" ? "selective" : "full",
      manifest: true, engines: 1, hlsPath: lazyHLSPath, bootstrapFeatureVideoPath: lazyVideoPath,
      bootstrapFeatureVideoIntegrity: integrity,
    },
  });
  appendManagedHead(env.document, [contract]);
  const queued = [];
  const vendorRequests = [];
  const originalLoader = env.document.scriptLoader;
  env.document.scriptLoader = (src, element) => {
    if (src === lazyVideoPath) {
      assert.equal(element.getAttribute("integrity"), integrity);
      assert.equal(element.nonce, nonce);
      queued.push(element);
    } else if (options.delayVendor && src === lazyHLSPath) {
      vendorRequests.push(element);
    } else {
      originalLoader(src, element);
    }
  };
  runScript(hostCompatibilityBundle, env.context, "host-compat.js");
  runScript(mode === "selective" ? bootstrapRuntimeSource : bootstrapSource, env.context, mode);
  return {
    env, queued, fallback, mount, vendorRequests,
    deliver() {
      runScript(playerScript, env.context, lazyVideoPath);
      queued.at(-1).onload();
    },
  };
}

test("an HLS vendor download cannot attach after switching to MP4", async () => {
  const { env, fallback, deliver, vendorRequests } = lazyVideoFixture("monolithic", { hls: true, delayVendor: true });
  await flushAsyncWork();
  deliver();
  await flushAsyncWork();
  assert.equal(vendorRequests.length, 1);

  env.context.__gosx_notify_shared_signal("$video.src", JSON.stringify("/video/replacement.mp4"));
  assert.equal(fallback.src, "/video/replacement.mp4");
  runScript(VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT, env.context, lazyHLSPath);
  vendorRequests[0].onload();
  await flushAsyncWork();
  assert.equal(env.context.__hlsInstances.length, 0);
  assert.equal(env.context.__gosx.engines.get("lazy-video")?.handle.video, fallback);
  assert.equal(fallback.src, "/video/replacement.mp4");
});

for (const outcome of ["vendor failure", "disposal while downloading"]) {
  test("video removes pending signal and DOM listeners after " + outcome, async () => {
    const { env, fallback, mount, deliver, vendorRequests } = lazyVideoFixture("selective", { hls: true, delayVendor: true });
    await flushAsyncWork();
    deliver();
    await flushAsyncWork();
    assert.equal(vendorRequests.length, 1);
    const subscribers = env.context.__gosx.sharedSignals.subscribers;
    assert.ok(subscribers.has("$video.command"));
    assert.ok(fallback.listeners.get("timeupdate").length > 0);

    if (outcome === "vendor failure") {
      vendorRequests[0].onerror();
      await flushAsyncWork();
    } else {
      await env.context.__gosx_dispose_page();
    }
    assert.equal(subscribers.has("$video.command"), false);
    assert.equal(fallback.listeners.get("timeupdate")?.length ?? 0, 0);
    assert.equal(env.context.__gosx.engines.size, 0);
    env.context.__gosx_notify_shared_signal("$video.command", JSON.stringify("play"));
    assert.equal(fallback.playCalls.length, 0);
    assert.equal(mount.children[0], fallback);

    if (outcome === "disposal while downloading") {
      runScript(VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT, env.context, lazyHLSPath);
      vendorRequests[0].onload();
      await flushAsyncWork();
      assert.equal(env.context.__hlsInstances.length, 0);
      assert.equal(env.context.__gosx.engines.size, 0);
    }
  });
}

for (const mode of ["selective", "monolithic"]) {
  for (const options of [{}, { hls: true, native: true }, { hls: true, native: false }]) {
    const backend = options.native ? "native HLS" : options.hls ? "MSE HLS" : "MP4";
    test(mode + " emitted video loads the player once and gates vendor download for " + backend, async () => {
      const { env, queued, fallback, mount, deliver } = lazyVideoFixture(mode, options);
      await flushAsyncWork();
      assert.equal(queued.length, 1);
      assert.equal(mount.children[0], fallback);
      assert.equal(env.context.__gosx_video_sync_js_create, undefined);
      assert.equal(env.fetchCalls.filter((call) => call.url === lazyHLSPath).length, 0);
      deliver();
      await flushAsyncWork();
      assert.equal(typeof env.context.__gosx_video_sync_js_create, "function");
      assert.ok(env.context.__gosx.engines.get("lazy-video")?.handle.video);
      assert.equal(env.fetchCalls.filter((call) => call.url === lazyHLSPath).length, options.hls && !options.native ? 1 : 0);
      await env.context.__gosx_dispose_page();
    });
  }

  test(mode + " emitted video retries a failed script without removing server playback", async () => {
    const { env, queued, mount, fallback, deliver } = lazyVideoFixture(mode);
    await flushAsyncWork();
    assert.equal(queued.length, 1);
    queued[0].onerror();
    await flushAsyncWork();
    assert.equal(mount.children[0], fallback);
    assert.equal(queued[0].parentNode, null);
    void env.context.__gosx_bootstrap_page();
    await flushAsyncWork();
    assert.equal(queued.length, 2);
    deliver();
    await flushAsyncWork();
    assert.ok(env.context.__gosx.engines.get("lazy-video"));
    await env.context.__gosx_dispose_page();
  });

  test(mode + " emitted video leaves a disposed mount untouched and shares its in-flight request", async () => {
    const { env, queued, mount, fallback, deliver } = lazyVideoFixture(mode);
    await flushAsyncWork();
    assert.equal(queued.length, 1);
    await env.context.__gosx_dispose_page();
    assert.equal(mount.children[0], fallback);
    const replacement = new FakeElement("div", null);
    replacement.id = mount.id;
    env.document.body.removeChild(mount);
    env.document.body.appendChild(replacement);
    void env.context.__gosx_bootstrap_page();
    await flushAsyncWork();
    assert.equal(queued.length, 1, "both pending generations use the same request");
    deliver();
    await flushAsyncWork();
    assert.equal(mount.children[0], fallback);
    assert.equal(env.context.__gosx.engines.get("lazy-video")?.mount, replacement);
    await env.context.__gosx_dispose_page();
  });
}
