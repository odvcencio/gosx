export const arity = Object.freeze({ constant: 0, uv: 0, time: 0, add: 2, sub: 2, mul: 2, min: 2, max: 2, mix: 3, sin: 1, abs: 1, normalize: 1, clamp01: 1, dot: 2 });

export function defaultGraph() {
  return {
    nodes: [
      { id: 'uv', op: 'uv', inputs: [], value: [0, 0, 0] },
      { id: 'time', op: 'time', inputs: [], value: [0, 0, 0] },
      { id: 'flow', op: 'add', inputs: ['uv', 'time'], value: [0, 0, 0] },
      { id: 'vein', op: 'sin', inputs: ['flow'], value: [0, 0, 0] },
      { id: 'cyan', op: 'constant', inputs: [], value: [0.015, 0.48, 0.55] },
      { id: 'copper', op: 'constant', inputs: [], value: [0.72, 0.19, 0.075] },
      { id: 'marble', op: 'mix', inputs: ['cyan', 'copper', 'vein'], value: [0, 0, 0] },
    ],
    output: 'marble',
  };
}

export function connect(graph, to, index, from) {
  const nodes = graph?.nodes;
  if (!Array.isArray(nodes)) throw new TypeError('invalid graph');
  const toNode = nodes.find(node => node.id === to);
  const fromNode = nodes.find(node => node.id === from);
  if (!toNode || !fromNode) throw new RangeError('missing node');
  const count = arity[toNode.op];
  if (count === undefined || !Number.isInteger(index) || index < 0 || index >= count) throw new RangeError('invalid input slot');
  const updated = nodes.map(node => ({ ...node, inputs: [...node.inputs] }));
  updated.find(node => node.id === to).inputs[index] = from;
  const byId = new Map(updated.map(node => [node.id, node]));
  const state = new Map();
  function visit(id) {
    if (state.get(id) === 1) throw new RangeError('connection creates cycle');
    if (state.get(id) === 2) return;
    state.set(id, 1);
    for (const dep of byId.get(id).inputs) {
      if (!byId.has(dep)) throw new RangeError('missing dependency');
      visit(dep);
    }
    state.set(id, 2);
  }
  for (const node of updated) visit(node.id);
  return { ...graph, nodes: updated };
}

export function normalizeCompiledArtifact(artifact) {
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) throw new TypeError('invalid compiled shader artifact');
  const wgsl = typeof artifact.wgsl === 'string' ? artifact.wgsl
    : typeof artifact.compiledWGSL === 'string' ? artifact.compiledWGSL
      : typeof artifact.code?.wgsl === 'string' ? artifact.code.wgsl : null;
  if (wgsl === null || !wgsl.trim()) throw new TypeError('compiled artifact is missing WGSL');
  const descriptor = Object.hasOwn(artifact, 'descriptor') ? artifact.descriptor
    : Object.hasOwn(artifact, 'pipeline') ? artifact.pipeline : {};
  const metadata = Object.hasOwn(artifact, 'metadata') ? artifact.metadata : {};
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) throw new TypeError('invalid shader descriptor metadata');
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new TypeError('invalid shader metadata');
  const fallback = artifact.fallback ?? artifact.glslFallback ?? null;
  if (fallback !== null && typeof fallback !== 'string') throw new TypeError('invalid GLSL preview fallback');
  return {
    wgsl,
    descriptor: { ...descriptor },
    metadata: { ...metadata },
    fallback,
  };
}

const vertexSource = `#version 300 es
in vec2 position;
out vec2 vUv;
void main(){ vUv=position*.5+.5; gl_Position=vec4(position,0.,1.); }`;
const fragmentSource = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 color;
uniform vec2 resolution; uniform float time;
vec3 gosxSurface(vec2 uv,float time);
void main(){
 vec2 p=(gl_FragCoord.xy-.5*resolution)/min(resolution.x,resolution.y);
 float r=length(p); vec3 bg=vec3(.035,.047,.06);
 float shadow=exp(-pow((p.y+.48)*8.,2.))*exp(-pow(p.x*3.,2.));
 bg-=shadow*.18;
 float edge=1.-smoothstep(.405-fwidth(r),.405+fwidth(r),r);
 vec3 n=vec3(p/.405,sqrt(max(0.,1.-r*r/(.405*.405))));
 vec2 uv=vec2(atan(n.z,n.x)*.15915+.5, asin(clamp(n.y,-1.,1.))*.3183+.5);
 vec3 base=gosxSurface(uv,time);
 vec3 l=normalize(vec3(-.48,.68,.9)); vec3 v=vec3(0.,0.,1.);
 float diffuse=max(dot(n,l),0.); vec3 h=normalize(l+v);
 float spec=pow(max(dot(n,h),0.),38.)*.48;
 float rim=pow(max(1.-n.z,0.),2.);
 float contour=.035+.035*rim;
 vec3 lit=base*(.24+.76*diffuse)+vec3(spec)+vec3(.12,.19,.24)*rim+contour;
 color=vec4(mix(bg,lit,edge),1.);
}`;

export function createPreview(canvas) {
  const gl = canvas?.getContext?.('webgl2', { antialias: true, alpha: false });
  if (!gl) throw new Error('WebGL2 is unavailable');
  let program = null, buffer = null, resolutionLoc = null, timeLoc = null, disposed = false, artifact = null;
  const diagnostics = [];
  function shader(type, source) {
    const s = gl.createShader(type);
    gl.shaderSource(s, source); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      const message = gl.getShaderInfoLog(s) || 'Shader compilation failed';
      gl.deleteShader(s); throw new Error(message);
    }
    return s;
  }
  function compile(glsl) {
    diagnostics.length = 0;
    let vs, fs, candidate;
    try {
      vs = shader(gl.VERTEX_SHADER, vertexSource);
      fs = shader(gl.FRAGMENT_SHADER, fragmentSource.replace('vec3 gosxSurface(vec2 uv,float time);', `${glsl}\n`));
      candidate = gl.createProgram(); gl.attachShader(candidate, vs); gl.attachShader(candidate, fs); gl.linkProgram(candidate);
      if (!gl.getProgramParameter(candidate, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(candidate) || 'Program link failed');
      if (!buffer) { buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,1,1]), gl.STATIC_DRAW); }
      const old = program; program = candidate; candidate = null;
      resolutionLoc = gl.getUniformLocation(program, 'resolution'); timeLoc = gl.getUniformLocation(program, 'time');
      if (old) gl.deleteProgram(old);
      return true;
    } catch (error) { diagnostics.push(String(error?.message ?? error)); return false; }
    finally {
      if (candidate) gl.deleteProgram(candidate);
      if (vs) gl.deleteShader(vs); if (fs) gl.deleteShader(fs);
    }
  }
  function compileArtifact(value) {
    diagnostics.length = 0;
    try {
      const accepted = normalizeCompiledArtifact(value);
      artifact = accepted;
      return accepted.fallback === null ? true : compile(accepted.fallback);
    } catch (error) {
      diagnostics.push(String(error?.message ?? error));
      return false;
    }
  }
  function render(seconds) {
    if (disposed || !program) return;
    const clientWidth = Number(canvas.clientWidth), clientHeight = Number(canvas.clientHeight);
    if (clientWidth > 0 && clientHeight > 0) {
      const dpr = Math.min(Number(globalThis.devicePixelRatio) || 1, 2);
      let width = Math.max(1, Math.round(clientWidth * dpr));
      let height = Math.max(1, Math.round(clientHeight * dpr));
      const scale = Math.min(1, 2048 / width, 2048 / height);
      width = Math.max(1, Math.round(width * scale)); height = Math.max(1, Math.round(height * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
    }
    const width = canvas.width || 1, height = canvas.height || 1;
    gl.viewport(0, 0, width, height); gl.clearColor(.035, .047, .06, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(program); gl.uniform2f(resolutionLoc, width, height); gl.uniform1f(timeLoc, Number(seconds) || 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    const loc = gl.getAttribLocation(program, 'position'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (program) gl.deleteProgram(program); if (buffer) gl.deleteBuffer(buffer);
    program = buffer = null; resolutionLoc = timeLoc = null;
  }
  return { compile, compileArtifact, get artifact() { return artifact; }, render, dispose, diagnostics };
}
export default createPreview;
