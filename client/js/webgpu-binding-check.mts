// checkGPUBindings makes a fake GPU device compare layouts and bind groups with
// the WGSL they serve. A real device rejects a pipeline whose layout lacks a
// binding its entry point uses, a bind group whose entries differ from its
// layout, and a texture bound in a way its usage flags do not allow or both
// read and written by one bind group. A plain fake accepts all of these, so a
// test can pass on a feature that no GPU can run.
//
// Wrap every fake device where the test builds it; webgpu-binding-check.test.mts
// enforces that. Problems fail the test file when it ends, not the call that
// made them, because renderer code catches device errors and falls back.

type Descriptor = Record<string, any>;

const problems = new Set<string>();
process.once("exit", () => {
  if (problems.size === 0) return;
  process.exitCode = 1;
  console.error(["A real GPU device would reject these bindings:", ...problems].join("\n  "));
});

const ascending = (a: number, b: number): number => a - b;

function functionBodies(code: string): Map<string, string> {
  const bodies = new Map<string, string>();
  for (const match of code.matchAll(/\bfn\s+(\w+)\s*\(/g)) {
    const open = code.indexOf("{", match.index);
    if (open < 0) break;
    let depth = 0, end = open;
    do {
      if (code[end] === "{") depth++;
      else if (code[end] === "}") depth--;
      end++;
    } while (depth > 0 && end < code.length);
    bodies.set(match[1], code.slice(open, end));
  }
  return bodies;
}

type Kind = "storage" | "texture" | "";
// GPUTextureUsage values from the WebGPU specification.
const textureUsage: Record<string, number> = { texture: 0x4, storage: 0x8 };

// usedBindings maps "group:binding" to the kind of each resource the entry point
// uses, directly or through the functions it calls. An "auto" layout holds
// exactly these. It returns null when the source has no such entry point.
export function usedBindings(source: string, stage: string, entryPoint?: string): Map<string, Kind> | null {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const resources = new Map<string, [key: string, kind: Kind]>();
  for (const match of code.matchAll(/((?:@(?:group|binding)\(\s*\d+\s*\)\s*){2})var(?:<[^>]*>\s*|\s+)(\w+)\s*:\s*(\w+)/g)) {
    const group = /@group\(\s*(\d+)/.exec(match[1]), binding = /@binding\(\s*(\d+)/.exec(match[1]);
    const kind = match[3].startsWith("texture_storage") ? "storage" : match[3].startsWith("texture_") ? "texture" : "";
    if (group && binding) resources.set(match[2], [`${Number(group[1])}:${Number(binding[1])}`, kind]);
  }
  const bodies = functionBodies(code), used = new Map<string, Kind>(), seen = new Set<string>();
  const entry = Array.from(code.matchAll(new RegExp(`@${stage}\\b[^{};]*?\\bfn\\s+(\\w+)`, "g")), (match) => match[1]).find((name) => !entryPoint || name === entryPoint);
  if (!entry) return null;
  const queue = [entry];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (seen.has(name)) continue;
    seen.add(name);
    for (const [identifier] of (bodies.get(name) || "").matchAll(/(?<![.\w])[A-Za-z_]\w*/g)) {
      const resource = resources.get(identifier);
      if (resource) used.set(...resource);
      else if (bodies.has(identifier)) queue.push(identifier);
    }
  }
  return used;
}

export function checkGPUBindings<T extends object>(device: T, report: (problem: string) => void = (problem) => { problems.add(problem); }): T {
  const shaders = new WeakMap<object, string>();
  const layouts = new WeakMap<object, Map<number, Kind>>();
  const pipelineLayouts = new WeakMap<object, object[]>();
  const layoutNames = new WeakMap<object, string>();
  const viewUsage = new WeakMap<object, number>();
  const target: Descriptor = device;
  const sorted = (bindings: Iterable<number>): number[] => [...bindings].sort(ascending);

  // after calls record with each object the device makes, whether it returns
  // the object or a promise.
  function after(method: string, record: (desc: Descriptor, made: any) => void): void {
    const create = target[method];
    if (typeof create !== "function") return;
    target[method] = function (this: unknown, desc: Descriptor, ...rest: unknown[]): unknown {
      const made = create.call(this, desc, ...rest);
      const keep = (value: any): any => { if (desc && value && typeof value === "object") record(desc, value); return value; };
      return typeof made?.then === "function" ? made.then(keep) : keep(made);
    };
  }

  function checkPipeline(desc: Descriptor, pipeline: Descriptor, stages: string[]): void {
    const used = new Map<string, { group: number; binding: number; kind: Kind; entry: string }>();
    for (const stage of stages) {
      const code = desc[stage]?.module && shaders.get(desc[stage].module);
      if (!code || !/\bfn\s/.test(code)) return; // placeholder text, not a shader
      const bindings = usedBindings(code, stage, desc[stage].entryPoint);
      if (!bindings) return report(`pipeline "${desc.label || ""}": the shader has no @${stage} function ${desc[stage].entryPoint || ""}`);
      for (const [key, kind] of bindings) {
        const [group, binding] = key.split(":").map(Number);
        used.set(key, { group, binding, kind, entry: desc[stage].entryPoint || stage });
      }
    }
    if (desc.layout && desc.layout !== "auto") {
      const groups = pipelineLayouts.get(desc.layout);
      if (!groups) return;
      if (typeof pipeline.getBindGroupLayout !== "function") pipeline.getBindGroupLayout = (index: number) => groups[index];
      for (const { group, binding, entry } of used.values()) {
        const layout = groups[group] ? layouts.get(groups[group]) : new Map();
        if (layout && !layout.has(binding)) report(`pipeline "${desc.label || ""}": the layout lacks @group(${group}) @binding(${binding}), which ${entry} uses`);
      }
      return;
    }
    const original = pipeline.getBindGroupLayout;
    pipeline.getBindGroupLayout = function (index: number): unknown {
      const layout = (typeof original === "function" && original.call(pipeline, index)) || {};
      layoutNames.set(layout, desc.label || "");
      layouts.set(layout, new Map([...used.values()].filter(({ group }) => group === index).map(({ binding, kind }) => [binding, kind])));
      return layout;
    };
  }

  after("createShaderModule", (desc, module) => { if (typeof desc.code === "string") shaders.set(module, desc.code); });
  after("createTexture", (desc, texture) => {
    const createView = texture.createView;
    if (typeof createView !== "function" || typeof desc.usage !== "number") return;
    texture.createView = function (...args: unknown[]): unknown {
      const view = createView.apply(texture, args);
      if (view && typeof view === "object") viewUsage.set(view, desc.usage);
      return view;
    };
  });
  after("createBindGroupLayout", (desc, layout) => {
    layouts.set(layout, new Map(Array.from(desc.entries || [], (entry: Descriptor) => [Number(entry.binding), entry.storageTexture ? "storage" : entry.texture ? "texture" : ""])));
  });
  after("createPipelineLayout", (desc, layout) => { pipelineLayouts.set(layout, Array.from(desc.bindGroupLayouts || [])); });
  for (const suffix of ["", "Async"]) {
    after("createComputePipeline" + suffix, (desc, pipeline) => checkPipeline(desc, pipeline, ["compute"]));
    after("createRenderPipeline" + suffix, (desc, pipeline) => checkPipeline(desc, pipeline, desc.fragment ? ["vertex", "fragment"] : ["vertex"]));
  }
  after("createBindGroup", (desc) => {
    const layout = desc.layout && layouts.get(desc.layout);
    if (!layout) return;
    const entries: Descriptor[] = Array.from(desc.entries || []), name = `bind group "${desc.label || layoutNames.get(desc.layout) || desc.layout.label || desc.layout.desc?.label || ""}"`;
    const have = sorted(entries.map((entry) => Number(entry.binding))), want = sorted(layout.keys());
    if (have.join() !== want.join()) report(`${name}: entries [${have}] do not match the layout [${want}]`);
    const written = new Set(entries.filter((entry) => layout.get(Number(entry.binding)) === "storage").map((entry) => entry.resource));
    for (const { binding, resource } of entries) {
      const kind = layout.get(Number(binding)), usage = resource && viewUsage.get(resource);
      if (kind && usage !== undefined && !(usage & textureUsage[kind])) report(`${name}: the texture at @binding(${binding}) was created without ${kind.toUpperCase()}_BINDING usage`);
      if (kind === "texture" && written.has(resource)) report(`${name}: the texture at @binding(${binding}) is also written`);
    }
  });
  return device;
}
