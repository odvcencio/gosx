interface Window {
  __gosxUpscaleReady: () => boolean;
  __gosxExerciseUpscale: () => Promise<unknown>;
}
type UpscalePattern = (x: number, y: number) => number;
interface UpscaleFixture {
  pattern: (x: number) => number; flags: number; backgroundDepth: number; groups: GPUBindGroup[];
  depthPass: (encoder: GPUCommandEncoder, index: number, jitter: number) => void;
}
(() => {
  const createShaderModule = GPUDevice.prototype.createShaderModule;
  const createView = GPUTexture.prototype.createView;
  const beginRenderPass = GPUCommandEncoder.prototype.beginRenderPass;
  const views = new WeakMap();
  const passes: Record<string, unknown[]> = {};
  let resolve: {device: GPUDevice; module: GPUShaderModule} | undefined;
  GPUDevice.prototype.createShaderModule = function(desc) {
    const module = createShaderModule.call(this, desc);
    if (desc.label === "taa-upscale-resolve") resolve = {device: this, module};
    return module;
  };
  GPUTexture.prototype.createView = function(desc) {
    const view = createView.call(this, desc);
    views.set(view, {label:this.label, width:this.width, height:this.height, format:this.format});
    return view;
  };
  GPUCommandEncoder.prototype.beginRenderPass = function(desc) {
    if (['gosx-taa-resolve','gosx-taa-copy','gosx-taa-velocity','gosx-exposure-apply'].includes(desc.label!)) {
      passes[desc.label!] = desc.colorAttachments.map(a => views.get(a.view));
    }
    return beginRenderPass.call(this, desc);
  };

  window.__gosxUpscaleReady = () => Boolean(resolve && passes['gosx-exposure-apply']);
  window.__gosxExerciseUpscale = async () => {
    const {device, module} = resolve!;
    const rendererPasses = structuredClone(passes);
    const width = 128, height = 64, outputWidth = 192, outputHeight = 96, stride = outputWidth * 4;
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC;
    const texture = (w: number, h: number, format: string) => device.createTexture({size:[w,h],format,usage});
    const input = texture(width,height,'rgba8unorm');
    const velocity = texture(width,height,'rgba16float');
    const history = [texture(outputWidth,outputHeight,'rgba8unorm'),texture(outputWidth,outputHeight,'rgba8unorm')];
    const confidence = history.map(() => texture(outputWidth,outputHeight,'rgba8unorm'));
    const depth = device.createTexture({size:[width,height], format:'depth24plus',
      usage:GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT});
    const depthView = depth.createView();
    const nextDepth = device.createTexture({size:[width,height], format:'depth24plus',
      usage:GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT});
    const depths = [depthView, nextDepth.createView()];
    const params = new Float32Array(96);
    for (let i = 0; i < 48; i += 16) for (let j = 0; j < 16; j += 5) params[i + j] = 1;
    params.set([.90,1.25,1,0],48);
    params.set([-1,-.5,.01],76);
    params.set(params.subarray(0,16),80);
    const uniform = device.createBuffer({size: params.byteLength, usage:GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    const readback = device.createBuffer({size: stride * outputHeight, usage:GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    const currentView = input.createView(), velocityView = velocity.createView(), sampler = device.createSampler({magFilter:'linear',minFilter:'linear'});
    const colorViews = history.map(t => t.createView()), confidenceViews = confidence.map(t => t.createView());
    const pipeline = await device.createRenderPipelineAsync({layout:'auto', vertex:{module,entryPoint:'vertexMain'},
      fragment:{module,entryPoint:'fragmentMain',targets:[{format:'rgba8unorm'},{format:'rgba8unorm'}]}});
    const group = (i: number, currentDepth: GPUTextureView, previousDepth: GPUTextureView) => device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
      {binding:0, resource:currentView}, {binding:1, resource:colorViews[1-i]}, {binding:2, resource:currentDepth},
      {binding:3, resource:velocityView}, {binding:4, resource:sampler}, {binding:5, resource:{buffer:uniform}},
      {binding:6, resource:previousDepth}, {binding:7, resource:confidenceViews[1-i]},
    ]});
    const groups = history.map((_,i) => group(i,depthView,depthView));
    const clear = device.createCommandEncoder();
    clear.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:depthView,depthClearValue:.5,depthLoadOp:'clear',depthStoreOp:'store'}}).end();
    device.queue.submit([clear.finish()]);
    function sample(x: number, y: number) {
      if (y < 6) return 115;
      return Math.round(128 + 46 * Math.sin(2 * Math.PI * (x * .235 + y * .108)));
    }
    function halton(index: number, base: number) {
      let sum = 0, inv = 1;
      while (index) { inv /= base; sum += inv * (index % base); index = Math.floor(index / base); }
      return sum;
    }
    function upload(jx: number, jy: number, pattern: UpscalePattern) {
      const bytes = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const code = pattern(x + .5 - jx, y + .5 - jy), i = (y * width + x) * 4;
        bytes[i] = bytes[i+1] = bytes[i+2] = code;
        bytes[i+3] = 128;
      }
      device.queue.writeTexture({texture:input},bytes,{bytesPerRow:width*4},[width,height]);
    }
    function draw(index: number, valid: boolean, x: number, y: number, previousX: number, previousY: number, read: boolean, fixture?: UpscaleFixture) {
      upload(x,y,fixture?.pattern || sample);
      params[50] = valid ? 1 : 0;
      params[51] = fixture?.flags || 0;
      params.set([x/width,y/height,previousX/width,previousY/height],52);
      device.queue.writeBuffer(uniform,0,params);
      const encoder = device.createCommandEncoder();
      if (fixture) fixture.depthPass(encoder, index, x);
      const pass = encoder.beginRenderPass({colorAttachments:[
        {view:colorViews[index],loadOp:'clear',storeOp:'store'},
        {view:confidenceViews[index],loadOp:'clear',storeOp:'store'},
      ]});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,(fixture?.groups || groups)[index]);
      pass.draw(3);
      pass.end();
      if (read) encoder.copyTextureToBuffer({texture:history[index]}, {buffer:readback,bytesPerRow:stride},[outputWidth,outputHeight]);
      device.queue.submit([encoder.finish()]);
    }
    async function score() {
      await readback.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(readback.getMappedRange());
      let error = 0, count = 0, constantError = 0, alphaError = 0;
      for (let y = 2; y < outputHeight-4; y++) for (let x = 4; x < outputWidth-4; x++) {
        const i = y * stride + x * 4;
        const ref = sample((x + .5) * width / outputWidth, (y + .5) * height / outputHeight);
        alphaError = Math.max(alphaError, Math.abs(bytes[i+3]-128));
        if (y < 5) constantError = Math.max(constantError, Math.abs(bytes[i]-115));
        if (y < 14) continue;
        error += (bytes[i]-ref)**2;
        count++;
      }
      readback.unmap();
      return {rms:Math.sqrt(error/count),constantError,alphaError,count};
    }
    async function scoreWires(jitters: number[][]) {
      // Perspective projection with clip Z = -eyeZ - .5 and clip W = -eyeZ.
      // The synthetic depth of each wire is .25 and its background is .5.
      params.set([1,0,0,0, 0,1,0,0, 0,0,0,-2, 0,0,-1,2], 0);
      const projection = [1,0,0,0, 0,1,0,0, 0,0,-1,-1, 0,0,-.5,0];
      params.set(projection,16);
      params.set(projection,32);
      const depthModule = device.createShaderModule({code: `
        @vertex fn vertexMain(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
          let points = array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));
          return vec4f(points[i],0.25,1.0);
        }`});
      const depthPipeline = await device.createRenderPipelineAsync({layout:'auto',vertex:{module:depthModule,entryPoint:'vertexMain'},
        depthStencil:{format:'depth24plus',depthWriteEnabled:true,depthCompare:'less'}});
      const foreground = 32, background = 216;
      const wires = [[19.28,.31],[40.5,.48],[64.02,.44],[85.77,.61],[105.67,.38]];
      const wireColor = (x: number) => wires.some(([center,w]) => Math.abs(x-center) < w/2) ? foreground : background;
      const fixture: UpscaleFixture = {
        flags: 2,
        backgroundDepth: .5,
        groups: depths.map((d,i) => group(i,d,depths[1-i])),
        pattern: wireColor,
        depthPass(encoder,index,jx) {
          const pass = encoder.beginRenderPass({colorAttachments:[],
            depthStencilAttachment:{view:depths[index],depthClearValue:this.backgroundDepth,depthLoadOp:'clear',depthStoreOp:'store'}});
          pass.setPipeline(depthPipeline);
          for (let x = 0; x < width; x++) if (this.pattern(x+.5-jx) === foreground) {
            pass.setScissorRect(x,0,1,height);
            pass.draw(3);
          }
          pass.end();
        },
      };
      const stepWidth = width/outputWidth;
      const expectedRow = (shift: number) => Array.from({length:outputWidth}, (_,i) => {
        const left = i*stepWidth+shift, right = left+stepWidth;
        const cover = wires.reduce((sum,[x,w]) => sum+Math.max(0, Math.min(right,x+w/2)-Math.max(left,x-w/2)),0);
        return background-(background-foreground)*cover/stepWidth;
      });
      const expectation = expectedRow(0);
      const support = expectation.flatMap((luma,i) => luma < background ? [i] : []);
      const line = async (columns = support) => {
        await readback.mapAsync(GPUMapMode.READ);
        const bytes = new Uint8Array(readback.getMappedRange());
        const row = columns.map(x => bytes[32*stride+x*4]);
        readback.unmap();
        return row;
      };
      const phases = 18;
      async function wireMeasures(accumulate: boolean) {
        const frames = [], steps = accumulate ? 4*phases : phases;
        for (let step = 0; step < steps; step++) {
          const [x,y] = jitters[step%phases], [oldX,oldY] = jitters[(step+phases-1)%phases];
          const read = step >= steps-phases;
          draw(step%2,accumulate && step>0,x,y,oldX,oldY,read,fixture);
          if (read) frames.push(await line());
        }
        let square = 0, change = 0;
        for (let i = 0; i < frames.length; i++) for (let j = 0; j < support.length; j++) {
          square += (frames[i][j]-expectation[support[j]])**2;
          if (i) change += (frames[i][j]-frames[i-1][j])**2;
        }
        return {rms:Math.sqrt(square/(frames.length*support.length)), shimmer:Math.sqrt(change/((frames.length-1)*support.length))};
      }
      const measured: Record<string, {rms: number; shimmer: number} | number[] | number> = {accumulated:await wireMeasures(true), spatial:await wireMeasures(false)};
      const allColumns = Array.from({length:outputWidth}, (_,i) => i);
      function translateCamera(current: number, previous: number) {
        params[8] = -2*current;
        params[12] = 2*current;
        params[16+12] = -current;
        params[32+12] = -previous;
        // The camera translation in clip space is proportional to
        // world W, which is 2(clipped W minus clipped Z) for this projection.
        params[80+8] = 2*(current-previous);
        params[80+12] = -2*(current-previous);
      }
      async function panMeasures(accumulate: boolean) {
        fixture.flags = 0;
        // Translate the camera along X by .36 render pixels at the wire's
        // eye depth of 2/3. The facade at eye depth 1 travels less each frame.
        const screenStep = .36, cameraStep = screenStep * (2/3) * 2/width;
        let square = 0, change = 0, samples = 0, changes = 0, previous: {target: number[]; color: number[]} | undefined;
        for (let step = 0; step < 3*phases; step++) {
          translateCamera(step*cameraStep,Math.max(0,step-1)*cameraStep);
          const shift = step*screenStep;
          fixture.pattern = x => wireColor(x+shift);
          const [x,y] = jitters[step%phases], [oldX,oldY] = jitters[(step+phases-1)%phases];
          const read = step >= phases;
          draw(step%2,accumulate && step>0,x,y,oldX,oldY,read,fixture);
          if (!read) continue;
          const target = expectedRow(shift), color = await line(allColumns);
          for (let i = 3; i < outputWidth-3; i++) {
            if (target[i] < background) { square += (color[i]-target[i])**2; samples++; }
            if (previous && (target[i] < background || previous.target[i] < background)) {
              change += ((color[i]-target[i])-(previous.color[i]-previous.target[i]))**2;
              changes++;
            }
          }
          previous = {target,color};
        }
        return {rms:Math.sqrt(square/samples), shimmer:Math.sqrt(change/changes)};
      }
      measured.panAccumulated = await panMeasures(true);
      measured.panSpatial = await panMeasures(false);
      const movingCenter = 40.5;
      const wireColumn = Math.floor(movingCenter/stepWidth);
      const near = support.indexOf(wireColumn);
      const lockStep = .1 * (2/3) * 2/width;
      async function missSequence(phases: number[][], removeWire = false) {
        fixture.flags = 0;
        fixture.backgroundDepth = .5;
        fixture.pattern = x => Math.abs(x-movingCenter) < .12 ? foreground : background;
        translateCamera(-lockStep,-2*lockStep);
        draw(0,false,0,0,0,0,false,fixture);
        translateCamera(0,-lockStep);
        draw(1,true,0,0,0,0,false,fixture);
        const result = [];
        let previousJitter = 0;
        for (let i = 0; i < phases.length; i++) {
          const [jitter, depth] = phases[i];
          fixture.backgroundDepth = depth;
          const center = movingCenter - .1 * (i+1);
          fixture.pattern = x => !removeWire && depth > .25 && Math.abs(x-center) < .12 ? foreground : background;
          if (Array.from({length:width}, (_, x) => fixture.pattern(x+.5-jitter)).includes(foreground)) {
            throw Error('the coverage-lock fixture sampled the wire during its missed phase');
          }
          translateCamera((i+1)*lockStep,i*lockStep);
          draw(i%2,true,jitter,0,previousJitter,0,true,fixture);
          result.push((await line([wireColumn]))[0]);
          previousJitter = jitter;
        }
        return result;
      }
      // The shifted raster centers miss the wire on three successive frames.
      // The second sequence puts a center on the predicted wire, with no hit.
      measured.missedCoverage = await missSequence([[.45,.5],[-.14,.5],[-.30,.5]]);
      measured.observedEmpty = (await missSequence([[.1,.5]], true))[0];
      measured.foregroundOccluded = (await missSequence([[.45,.125]]))[0];
      translateCamera(0,0);
      fixture.backgroundDepth = .5;
      // Write a mover across an otherwise static footprint, then move its
      // silhouette away. Its newly revealed background must be fresh.
      const velocities = new Uint16Array(width*height*4);
      for (let y = 0; y < height; y++) {
        const i = (y*width+Math.floor(movingCenter))*4;
        velocities[i+2] = 0x3955; // Eye-space depth 2/3 encoded as half floats.
        velocities[i+3] = 0xb955;
      }
      device.queue.writeTexture({texture:velocity},velocities,{bytesPerRow:width*8},[width,height]);
      fixture.flags = 3;
      fixture.pattern = x => Math.abs(x-movingCenter) < .24 ? foreground : background;
      draw(0,false,0,0,0,0,false,fixture);
      draw(1,true,0,0,0,0,true,fixture);
      measured.beforeReveal = (await line())[near];
      fixture.pattern = () => background;
      draw(0,true,0,0,0,0,true,fixture);
      measured.afterReveal = (await line())[near];
      // Replace both depth layers after establishing stationary coverage.
      fixture.flags = 2;
      fixture.pattern = x => Math.abs(x-movingCenter) < .24 ? foreground : background;
      draw(0,false,0,0,0,0,false,fixture);
      draw(1,true,0,0,0,0,false,fixture);
      fixture.backgroundDepth = .75;
      fixture.pattern = () => background;
      draw(0,true,0,0,0,0,true,fixture);
      measured.newLayer = (await line())[near];
      return measured;
    }
    try {
      // Compare accumulated output with the same shader's spatial seed at the
      // same four jitter phases. The continuous signal is defined above.
      const phases = 18, steps = 2*phases;
      const jitters = Array.from({length:steps+1}, (_,i) => i === 0 ? [0,0] : [halton(i%phases+1,2)-.5,halton(i%phases+1,3)-.5]);
      const accumulated = [], spatial = [];
      for (let step = 0; step <= steps; step++) {
        const [x,y] = jitters[step], [previousX,previousY] = jitters[Math.max(0,step-1)];
        const read = step > steps-4;
        draw(step%2,step>0,x,y,previousX,previousY,read);
        if (read) accumulated.push(await score());
      }
      for (let step = steps-3; step <= steps; step++) {
        const [x,y] = jitters[step];
        draw(step%2,false,x,y,0,0,true);
        spatial.push(await score());
      }
      return {accumulated,spatial,rendererPasses,wires:await scoreWires(jitters)};
    } finally {
      for (const t of [input,velocity,depth,nextDepth,...history,...confidence]) t.destroy();
      uniform.destroy();
      readback.destroy();
    }
  };
})();
