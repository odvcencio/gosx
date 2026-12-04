interface Window {
  __gosxExerciseHistory: () => Promise<unknown>;
  __gosxHasTAAResolve: () => boolean;
}
(() => {
  const createShaderModule = GPUDevice.prototype.createShaderModule;
  let resolve: {device: GPUDevice; module: GPUShaderModule} | undefined;
  GPUDevice.prototype.createShaderModule = function(desc) {
    const module = createShaderModule.call(this, desc);
    if (desc.label === "taa-resolve") resolve = {device: this, module};
    return module;
  };

  window.__gosxExerciseHistory = async () => {
    if (!resolve) throw Error("the renderer did not compile a TAA resolve");
    const {device, module} = resolve;
    const width = 256, height = 32, stride = width * 4;
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC;
    const texture = () => device.createTexture({size: [width,height], format: "rgba8unorm", usage});
    const current = texture(), history = [texture(), texture()];
    const confidence = history.map(() => device.createTexture({size: [width,height], format: "r8unorm", usage}));
    const velocity = device.createTexture({size: [width,height], format: "rgba16float", usage});
    const makeDepth = () => device.createTexture({size: [width,height], format: "depth24plus",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING});
    const depth = makeDepth(), oldDepth = makeDepth();
    const params = new Float32Array(96);
    for (let i = 0; i < 48; i += 16) for (let j = 0; j < 16; j += 5) params[i + j] = 1;
    [params[48], params[49], params[50]] = [.88, 1.2, 1];
    // Decode depth 0.5 as one view unit and depth 0 as half a unit.
    params.set([-1, -.5, .01], 76);
    const uniforms = device.createBuffer({size: params.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    const dx = .43, dy = .19, steps = 24, sampledFrames = 8, frameBytes = stride * height;
    const readback = device.createBuffer({size: frameBytes * sampledFrames,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    const pipeline = await device.createRenderPipelineAsync({
      layout: "auto", vertex: {module, entryPoint: "vertexMain"},
      fragment: {module, entryPoint: "fragmentMain", targets: [{format: "rgba8unorm"}, {format: "r8unorm"}]},
    });
    const sampler = device.createSampler({magFilter: "linear", minFilter: "linear"});
    const views = history.map(image=>image.createView());
    const confidenceViews = confidence.map(image => image.createView());
    const currentView = current.createView(), depthView = depth.createView(), velocityView = velocity.createView(), oldDepthView = oldDepth.createView();
    const bindHistory = (index: number, historyDepth: GPUTextureView) => device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [
      {binding: 0, resource: currentView}, {binding: 1, resource: views[index]}, {binding: 2, resource: depthView},
      {binding: 3, resource: velocityView}, {binding: 4, resource: sampler}, {binding: 5, resource: {buffer: uniforms}},
      {binding: 6, resource: historyDepth},
      {binding: 7, resource: confidenceViews[index]},
    ]});
    const groups = views.map((_, index) => bindHistory(index, depthView));
    function resolveInto(encoder: GPUCommandEncoder, index: number, group: GPUBindGroup) {
      const pass = encoder.beginRenderPass({colorAttachments: [
        {view: views[index], loadOp: "clear", storeOp: "store"},
        {view: confidenceViews[index], loadOp: "clear", storeOp: "store"},
      ]});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    }
    function clearDepth(encoder: GPUCommandEncoder, view: GPUTextureView, value: number) {
      encoder.beginRenderPass({colorAttachments: [], depthStencilAttachment: {
        view, depthClearValue: value, depthLoadOp: "clear", depthStoreOp: "store",
      }}).end();
    }
    const fill = device.createCommandEncoder();
    clearDepth(fill, depthView, .5);
    device.queue.submit([fill.finish()]);

    function brightness(x: number, y: number, step: number) {
      if (y < 8) return .45;
      const nx = x + dx * step, ny = y + dy * step;
      const angle = y < 18 ? .36 * nx : .265 * nx + .205 * ny;
      return .5 + .24 * Math.sin(2 * Math.PI * angle);
    }
    function upload(image: GPUTexture, step: number) {
      const data = new Uint8Array(stride * height);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = y * stride + x * 4;
        data[i] = data[i+1] = data[i+2] = Math.round(brightness(x,y,step) * 255);
        data[i+3] = 255;
      }
      device.queue.writeTexture({texture: image}, data, {bytesPerRow: stride}, [width,height]);
    }
    upload(history[0], 0);
    try {
      for (let step = 1; step <= steps; step++) {
        upload(current, step);
        params.set([-step*dx/width, -step*dy/height, -(step-1)*dx/width, -(step-1)*dy/height], 52);
        device.queue.writeBuffer(uniforms, 0, params);
        const encoder = device.createCommandEncoder();
        resolveInto(encoder, step%2, groups[(step-1)%2]);
        const sample = step - (steps - sampledFrames + 1);
        if (sample >= 0) encoder.copyTextureToBuffer({texture:history[step%2]},
          {buffer:readback, offset:sample * frameBytes, bytesPerRow:stride}, [width,height]);
        device.queue.submit([encoder.finish()]);
      }
      await readback.mapAsync(GPUMapMode.READ);
      const pixels = new Uint8Array(readback.getMappedRange());
      const ranges = {constant:[3,5], horizontal:[11,15], diagonal:[21,29]};
      const metrics: Record<string, {rms: number; maxError: number; count: number}> = {};
      for (const [name, [top,bottom]] of Object.entries(ranges)) {
        let squared = 0, maxError = 0, count = 0;
        for (let sample = 0; sample < sampledFrames; sample++) {
          const step = steps - sampledFrames + sample + 1;
          for (let y = top; y < bottom; y++) for (let x = 8; x < width-8; x++) {
            const actual = pixels[sample * frameBytes + stride*y + 4*x];
            const error = Math.abs(actual - Math.round(255 * brightness(x,y,step)));
            squared += error * error;
            maxError = Math.max(maxError,error);
            count++;
          }
        }
        metrics[name] = {rms: Math.sqrt(squared/count), maxError, count};
      }
      readback.unmap();
      const edgePixels = new Uint8Array(frameBytes).fill(255);
      const oldPixels = new Uint8Array(frameBytes).fill(112);
      for (let i = 0; i < frameBytes; i += 4) {
        edgePixels.fill(80 + 24 * ((i / 4 % width) % 3), i, i + 3);
        oldPixels[i + 3] = 255;
      }
      device.queue.writeTexture({texture: current}, edgePixels, {bytesPerRow: stride}, [width,height]);
      device.queue.writeTexture({texture: history[0]}, oldPixels, {bytesPerRow: stride}, [width,height]);
      const depthGroups = views.map((_, index) => bindHistory(index, oldDepthView));
      const confidenceBytes = new Uint8Array(width * height).fill(255);
      const uploadConfidence = (index: number) => device.queue.writeTexture({texture: confidence[index]}, confidenceBytes, {bytesPerRow:width}, [width,height]);
      uploadConfidence(0);
      const velocities = new Uint16Array(width * height * 4);
      params.fill(0, 52, 56);
      const uploadVelocity = () => device.queue.writeTexture({texture: velocity}, velocities, {bytesPerRow: width * 8}, [width,height]);
      async function readEdge(prepare: (encoder: GPUCommandEncoder) => void, source = 0) {
        const encoder = device.createCommandEncoder();
        prepare(encoder);
        device.queue.writeBuffer(uniforms, 0, params);
        const target = 1 - source;
        resolveInto(encoder, target, depthGroups[source]);
        const origin = {x:127};
        encoder.copyTextureToBuffer({texture: history[target], origin}, {buffer: readback}, [1,1]);
        encoder.copyTextureToBuffer({texture: confidence[target], origin}, {buffer: readback, offset:4}, [1,1]);
        device.queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const data = new Uint8Array(readback.getMappedRange());
        const pixel = {color:data[0], alpha:data[3], confidence:data[4]};
        readback.unmap();
        return pixel;
      }
      const resolveEdge = async (prepare: (encoder: GPUCommandEncoder) => void) => (await readEdge(prepare)).color;
      const edge = (depthValue: number, currentW = 0, previousW = 0) => resolveEdge(encoder => {
        params[51] = currentW ? 1 : 0;
        if (currentW) {
          for (let i = 0; i < velocities.length; i += 4) {
            velocities[i + 2] = currentW;
            velocities[i + 3] = previousW;
          }
          uploadVelocity();
        }
        clearDepth(encoder, oldDepthView, depthValue);
      });
      // The history color fits both neighborhoods. Only a matching depth should
      // let it alter the center pixel. The mover's W values are IEEE binary16.
      const rejection = {
        current: edgePixels[127 * 4],
        staticMatch: await edge(.5),
        disocclusion: await edge(0),
        sky: await edge(1),
        moverMatch: await edge(0, 0x3c00, 0xb800),
        moverMismatch: await edge(0, 0x3c00, 0xba00),
        hiddenMover: await edge(0, 0x4000, 0xb800),
      };
      const stamp = device.createShaderModule({code: `@fragment fn fragmentMain() -> @builtin(frag_depth) f32 { return 0.5; }`});
      const stampPipeline = await device.createRenderPipelineAsync({layout: "auto",
        vertex: {module, entryPoint: "vertexMain"}, fragment: {module: stamp, targets: []},
        depthStencil: {format: "depth24plus", depthWriteEnabled: true, depthCompare: "always"},
      });
      function depthStripes(encoder: GPUCommandEncoder, view: GPUTextureView, ranges: number[][]) {
        const pass = encoder.beginRenderPass({colorAttachments: [], depthStencilAttachment: {
          view, depthClearValue: 0, depthLoadOp: "clear", depthStoreOp: "store",
        }});
        pass.setPipeline(stampPipeline);
        for (const [start, length] of ranges) {
          pass.setScissorRect(start, 0, length, height);
          pass.draw(3);
        }
        pass.end();
      }
      // Pixel 127 is the receiver, with a one-texel donor on its left. Motion
      // and view depths are binary16. 0x1c00 is one horizontal pixel in UVs.
      const onePixel = 0x1c00, unitW = 0x3c00, previousUnitW = 0xbc00;
      const dilationFrame = ({enabled = true, oldX = 128, donorX = onePixel, donorW = unitW,
        centerA = 0, foregroundAtDonor = false} = {}) => readEdge(encoder => {
        velocities.fill(0);
        velocities.set([donorX, 0, donorW, previousUnitW], 4 * 126);
        velocities.set([0, 0, unitW, centerA], 4 * 127);
        uploadVelocity();
        params[51] = 1;
        params[79] = enabled ? 1 : 0;
        if (foregroundAtDonor) depthStripes(encoder, depthView, [[0,126], [127,width-127]]);
        else clearDepth(encoder, depthView, .5);
        depthStripes(encoder, oldDepthView, oldX < 0 ? [] : [[oldX,1]]);
      });
      const dilationSample = async (options?: Parameters<typeof dilationFrame>[0]) => (await dilationFrame(options)).color;
      const dilation = {
        original: await dilationSample({enabled:false}),
        borrowed: await dilationSample(),
        oldSilhouette: await dilationSample({oldX:126, donorX:0, centerA:previousUnitW}),
        differentLayer: await dilationSample({donorW:0x3800, foregroundAtDonor:true}),
        hiddenDonor: await dilationSample({foregroundAtDonor:true}),
        mismatchedHistory: await dilationSample({oldX:-1}),
        conflictingMotion: await dilationSample({oldX:129, donorX:0x2000, centerA:previousUnitW}),
        reactiveOriginal: await dilationSample({centerA:0x4000, enabled:false}),
        reactive: await dilationSample({centerA:0x4000}),
      };
      // Two jitter phases of the same edge in object space have opposing
      // luminance error around its known converged value of 104.
      for (let i = 0; i < frameBytes; i += 4) oldPixels.fill(104, i, i + 3);
      device.queue.writeTexture({texture: history[0]}, oldPixels, {bytesPerRow: stride}, [width,height]);
      const phases = [];
      for (const value of [96,112]) {
        edgePixels.fill(value, 4 * 127, 4 * 127 + 3);
        device.queue.writeTexture({texture: current}, edgePixels, {bytesPerRow: stride}, [width,height]);
        phases.push([await dilationSample({enabled:false}), await dilationSample()]);
      }
      const borrowedConfidence = (await dilationFrame()).confidence;
      const reactiveConfidence = (await dilationFrame({centerA:0x4000})).confidence;

      edgePixels.fill(104, 4 * 127, 4 * 127 + 3);
      for (let i = 3; i < frameBytes; i += 4) edgePixels[i] = oldPixels[i] = 128;
      device.queue.writeTexture({texture: current}, edgePixels, {bytesPerRow: stride}, [width,height]);
      const staticStep = (source: number, valid: boolean, oldDepthValue: number) => readEdge(encoder => {
        params[50] = valid ? 1 : 0;
        params[51] = params[79] = 0;
        clearDepth(encoder, depthView, .5);
        clearDepth(encoder, oldDepthView, oldDepthValue);
      }, source);
      const ramp = [await staticStep(0, false, .5)];
      for (let frame = 1; frame <= 4; frame++) ramp.push(await staticStep(frame%2, true, .5));
      const seedOldColor = (index: number, value: number) => {
        for (let i = 0; i < frameBytes; i += 4) oldPixels.fill(value, i, i + 3);
        device.queue.writeTexture({texture: history[index]}, oldPixels, {bytesPerRow: stride}, [width,height]);
      };
      seedOldColor(1, 112);
      const revealed = await staticStep(1, true, 0);
      seedOldColor(0, 112);
      const rebuilding = await staticStep(0, true, .5);
      uploadConfidence(0);
      const established = await staticStep(0, true, .5);
      seedOldColor(0, 255);
      const shadingCut = await staticStep(0, true, .5);

      seedOldColor(0, 104);
      velocities.fill(0);
      velocities.set([onePixel, 0, unitW, previousUnitW], 4 * 127);
      uploadVelocity();
      const movingStep = (mover = true) => readEdge(encoder => {
        params[51] = mover ? 1 : 0;
        // Move the static reprojected sample to the same coordinate as the
        // motion vector. Both branches have identical depth and history.
        params[44] = mover ? 0 : 2 / width;
        clearDepth(encoder, oldDepthView, .5);
      });
      const movingPhases = [];
      for (const value of [88,120]) {
        edgePixels.fill(value, 4 * 127, 4 * 127 + 3);
        device.queue.writeTexture({texture: current}, edgePixels, {bytesPerRow: stride}, [width,height]);
        movingPhases.push([(await movingStep(false)).color, (await movingStep()).color]);
      }
      confidenceBytes.fill(0);
      confidenceBytes[128] = 255;
      uploadConfidence(0);
      const reprojected = await movingStep();
      return {steps, sampledFrames, translation:[dx,dy], metrics, rejection, dilation, phases,
        confidence: {ramp, revealed, rebuilding, established, shadingCut, reprojected, borrowedConfidence, reactiveConfidence, movingPhases}};
    } finally {
      for (const image of [current, ...history, ...confidence, velocity, depth, oldDepth]) image.destroy();
      uniforms.destroy();
      readback.destroy();
    }
  };
  window.__gosxHasTAAResolve = () => !!resolve;
})();
