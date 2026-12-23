// scene3dgate page probe. Install it before the page scripts run (for example
// with Page.addScriptToEvaluateOnNewDocument). It records, without changing
// what the page draws:
//   - WebGPU validation errors: an uncapturederror listener on every device,
//     the result of every popErrorScope the page makes, and its own validation
//     error scope around queue.submit and each create* call;
//   - lost devices (other than a deliberate destroy);
//   - GPU frame time from the runtime's gosx:scene3d:perf events, and the CPU
//     frame interval from requestAnimationFrame.
// Read it with window.__gosxGate.report().
(function () {
  if (window.__gosxGate) return;
  var g = {
    devices: 0, timestampQuery: false, recording: false,
    uncaptured: 0, scoped: 0, lost: 0, errors: [],
    gpuFrameMS: [], gpuPassFrameMS: [], cpuFrameMS: [], gpuAttrMS: [], gpuTimingState: "", lastAttrMS: 0
  };
  window.__gosxGate = g;
  window.__gosx_scene3d_perf = true;

  function note(kind, text) {
    g[kind]++;
    if (g.errors.length < 20) g.errors.push(kind + ": " + String(text).slice(0, 300));
  }

  document.addEventListener("gosx:scene3d:perf", function (e) {
    var d = e.detail || {};
    if (!g.recording || d.source !== "gpu-timestamp") return;
    if (d.scope === "frame" && isFinite(d.gpuMS) && d.gpuMS > 0) g.gpuFrameMS.push(d.gpuMS);
    else if (d.scope === "passes" && isFinite(d.frameMS) && d.frameMS > 0) g.gpuPassFrameMS.push(d.frameMS);
  });

  var last = 0;
  function tick(now) {
    if (g.recording && last) g.cpuFrameMS.push(now - last);
    last = now;
    if (g.recording) {
      var el = document.querySelector("[data-gosx-scene3d-mounted]");
      if (el) {
        g.gpuTimingState = el.getAttribute("data-gosx-scene3d-webgpu-gpu-timing") || "";
        var ms = Number(el.getAttribute("data-gosx-scene3d-webgpu-gpu-ms"));
        if (isFinite(ms) && ms > 0 && ms !== g.lastAttrMS) { g.lastAttrMS = ms; g.gpuAttrMS.push(ms); }
      }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  g.reset = function () {
    g.gpuFrameMS = []; g.gpuPassFrameMS = []; g.cpuFrameMS = []; g.gpuAttrMS = []; g.lastAttrMS = 0; last = 0;
    g.recording = true;
  };
  g.stop = function () { g.recording = false; };
  g.report = function () {
    return {
      devices: g.devices, timestampQuery: g.timestampQuery,
      uncaptured: g.uncaptured, scoped: g.scoped, lost: g.lost, errors: g.errors,
      gpuFrameMS: g.gpuFrameMS, gpuPassFrameMS: g.gpuPassFrameMS, cpuFrameMS: g.cpuFrameMS,
      gpuAttrMS: g.gpuAttrMS, gpuTimingState: g.gpuTimingState
    };
  };

  if (typeof GPUAdapter === "undefined" || typeof GPUDevice === "undefined") return;

  var origPush = GPUDevice.prototype.pushErrorScope;
  var origPop = GPUDevice.prototype.popErrorScope;
  // Observe the page's own scopes without consuming their result.
  GPUDevice.prototype.popErrorScope = function () {
    var p = origPop.apply(this, arguments);
    p.then(function (err) { if (err) note("scoped", "page scope: " + err.message); }, function () {});
    return p;
  };

  function scoped(device, target, name) {
    var orig = target[name];
    if (typeof orig !== "function") return;
    target[name] = function () {
      origPush.call(device, "validation");
      try {
        return orig.apply(this, arguments);
      } finally {
        origPop.call(device).then(function (err) { if (err) note("scoped", name + ": " + err.message); }, function () {});
      }
    };
  }

  var origRequest = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function () {
    return origRequest.apply(this, arguments).then(function (device) {
      if (!device) return device;
      g.devices++;
      if (device.features && device.features.has && device.features.has("timestamp-query")) g.timestampQuery = true;
      device.addEventListener("uncapturederror", function (e) {
        note("uncaptured", e.error && e.error.message);
      });
      if (device.lost) device.lost.then(function (info) {
        if (info && info.reason !== "destroyed") note("lost", info.reason + " " + info.message);
      });
      ["createShaderModule", "createBindGroupLayout", "createPipelineLayout", "createBindGroup",
       "createRenderPipeline", "createComputePipeline", "createBuffer", "createTexture", "createSampler"
      ].forEach(function (n) { scoped(device, device, n); });
      scoped(device, device.queue, "submit");
      return device;
    });
  };
})();
