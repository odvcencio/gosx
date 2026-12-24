import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { readBuilt } from "./built-runtime.mts";
import {
  appendManagedHead, bootstrapFeatureEnginesSource, bootstrapRuntimeSource, bootstrapSource,
  createContext, FakeElement, flushAsyncWork, freshFeatureBundleSource, hostCompatibilityBundle,
  installManualTimers, runScript, sharedSignalValue,
  VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT,
} from "./runtime-test-harness.ts";
import type { FetchRoute } from "./runtime-test-harness.ts";

const lazyVideoPath = "/runtime/bootstrap-feature-video.2a5d.js";
const lazyHLSPath = "/runtime/hls.18c9.js";
const integrity = "sha384-test-video-integrity";
const nonce = "test-video-nonce";
const playerScript = readBuilt("bootstrap-feature-video.js");

type LazyVideoFixtureOptions = {
  native?: boolean;
  canPlayTypes?: Record<string, string>;
  noSrc?: boolean;
  hls?: boolean;
  props?: Record<string, unknown>;
  hlsScript?: string;
  fetchRoutes?: Record<string, FetchRoute>;
  delayVendor?: boolean;
  fresh?: boolean;
};
function lazyVideoFixture(mode: string, options: LazyVideoFixtureOptions = {}) {
  const mount = new FakeElement("div", null);
  mount.id = "lazy-video";
  const fallback = new FakeElement("video", null);
  fallback.id = "server-video";
  if (options.native) fallback.setCanPlayType("application/vnd.apple.mpegurl", "probably");
  for (const [type, answer] of Object.entries(options.canPlayTypes || {})) {
    fallback.setCanPlayType(type, answer);
  }
  mount.appendChild(fallback);
  const env = createContext({
    elements: [mount],
    hostCompatibility: false,
    manifest: { engines: [{
      id: "lazy-video", component: "GoSXVideo", kind: "video", mountId: mount.id,
      props: Object.assign(
        options.noSrc ? {} : { src: options.hls ? "/video/live.m3u8" : "/video/clip.mp4" },
        options.props || {},
      ),
    }] },
    fetchRoutes: Object.assign({
      "/gosx/bootstrap-feature-engines.js": { text: bootstrapFeatureEnginesSource },
      [lazyHLSPath]: { text: options.hlsScript || VIDEO_PRIMITIVES_FAKE_HLS_SCRIPT },
    }, options.fetchRoutes || {}),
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
  const queued: FakeElement[] = [];
  const vendorRequests: FakeElement[] = [];
  const originalLoader = env.document.scriptLoader;
  env.document.scriptLoader = (src, element) => {
    if (src === lazyVideoPath) {
      assert.equal(element.getAttribute("integrity"), integrity);
      assert.equal(element.nonce, nonce);
      queued.push(element);
    } else if (options.delayVendor && src === lazyHLSPath) {
      vendorRequests.push(element);
    } else {
      originalLoader!(src, element);
    }
  };
  runScript(hostCompatibilityBundle, env.context, "host-compat.js");
  runScript(mode === "selective" ? bootstrapRuntimeSource : bootstrapSource, env.context, mode);
  return {
    env, queued, fallback, mount, vendorRequests,
    deliver() {
      runScript(options.fresh ? freshFeatureBundleSource("video") : playerScript, env.context, lazyVideoPath);
      queued.at(-1)!.onload!();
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
  vendorRequests[0].onload!();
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
    assert.ok(fallback.listeners.get("timeupdate")!.length > 0);

    if (outcome === "vendor failure") {
      vendorRequests[0].onerror!();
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
      vendorRequests[0].onload!();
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
    queued[0].onerror!();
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

test("authored source lists leave the video src attribute absent for selection", async () => {
  const { env, fallback, deliver } = lazyVideoFixture("monolithic", {
    fresh: true,
    noSrc: true,
    canPlayTypes: { "video/mp4": "probably" },
    props: { sources: [{ src: "/video/clip.mp4", type: "video/mp4" }] },
  });
  await flushAsyncWork();
  deliver();
  await flushAsyncWork();
  await flushAsyncWork();
  assert.ok(env.context.__gosx.engines.get("lazy-video")?.handle.video);
  const source = fallback.children.find((child: { tagName: string }) => child.tagName === "SOURCE");
  assert.ok(source, "the authored <source> child is installed");
  assert.equal(source.getAttribute("src"), "/video/clip.mp4");
  // A present-but-empty src attribute fails the browser's resource
  // selection before it considers <source> children. The fake element
  // records the property assignment the built code makes, so assert both
  // the attribute and that no empty assignment happened.
  assert.equal(fallback.getAttribute("src"), null);
  assert.notEqual(fallback.src, "", "applySource must not assign an empty src");
  assert.ok(fallback.loadCalls.length >= 1, "load() runs selection over the source children");
});

test("HLS subtitle selection uses the prototype subtitleTrack setter and real track index", async () => {
  const hlsScript = [
    "window.__hlsInstances = [];",
    "window.Hls = class FakeHls {",
    "  constructor(config) {",
    "    this.config = config; this.handlers = {}; this._subtitleTrack = -1;",
    '    this.subtitleTracks = [{ name: "English" }, { name: "Francais" }];',
    "    this.subtitleTrackSets = []; window.__hlsInstances.push(this);",
    "  }",
    "  set subtitleTrack(value) { this._subtitleTrack = value; this.subtitleTrackSets.push(value); }",
    "  get subtitleTrack() { return this._subtitleTrack; }",
    "  attachMedia(video) { this.video = video; }",
    "  loadSource(src) { this.src = src; }",
    "  on(event, handler) { this.handlers[event] = handler; }",
    "  destroy() {}",
    "};",
    "window.Hls.isSupported = function() { return true; };",
    'window.Hls.Events = { MANIFEST_PARSED: "hlsManifestParsed", SUBTITLE_TRACKS_UPDATED: "hlsSubtitleTracksUpdated", ERROR: "hlsError", AUDIO_TRACKS_UPDATED: "hlsAudioTracksUpdated", AUDIO_TRACK_SWITCHED: "hlsAudioTrackSwitched", LEVELS_UPDATED: "hlsLevelsUpdated", LEVEL_SWITCHED: "hlsLevelSwitched", LEVEL_LOADED: "hlsLevelLoaded" };',
  ].join("\n");
  const { env, deliver } = lazyVideoFixture("monolithic", {
    fresh: true,
    hls: true,
    hlsScript,
    props: {
      subtitleTrack: "Francais",
      subtitleTracks: [
        { id: "English", src: "/subs/en.vtt" },
        { id: "Francais", src: "/subs/fr.vtt" },
      ],
    },
    fetchRoutes: {
      "/subs/en.vtt": { text: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n" },
      "/subs/fr.vtt": { text: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nBonjour\n" },
    },
  });
  await flushAsyncWork();
  deliver();
  await flushAsyncWork();
  await flushAsyncWork();
  assert.equal(env.context.__hlsInstances.length, 1);
  assert.deepEqual(Array.from(env.context.__hlsInstances[0].subtitleTrackSets), [1]);
});

test("an expired subtitle retry does not overwrite a newer track's ready state", async () => {
  const { env, deliver } = lazyVideoFixture("monolithic", {
    fresh: true,
    props: {
      subtitleTrack: "en",
      subtitles: { retryLimit: 1 },
      subtitleTracks: [
        { id: "en", src: "/subs/en.vtt" },
        { id: "fr", src: "/subs/fr.vtt" },
      ],
    },
    fetchRoutes: {
      "/subs/en.vtt": () => ({ status: 202, headers: { "Retry-After": "0.5" } }),
      "/subs/fr.vtt": { text: "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nBonjour\n" },
    },
  });
  const timers = installManualTimers(env.context);
  await flushAsyncWork();
  deliver();
  await flushAsyncWork();
  await flushAsyncWork();
  assert.equal(sharedSignalValue(env, "$video.subtitleStatus"), "warming");
  env.context.__gosx_notify_shared_signal("$video.subtitleTrack", JSON.stringify("fr"));
  await flushAsyncWork();
  await flushAsyncWork();
  assert.equal(sharedSignalValue(env, "$video.subtitleStatus"), "ready");
  // Track en's retry timer expires after fr already loaded: its terminal
  // timeout must not overwrite fr's ready state.
  assert.ok(timers.runDelay(500) >= 1, "expected en's retry timer to be pending");
  await flushAsyncWork();
  assert.equal(sharedSignalValue(env, "$video.subtitleStatus"), "ready");
});
