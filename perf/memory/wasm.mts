export function installWasmMeter() {
  const wasm = WebAssembly;
  const memoryDescriptor = Object.getOwnPropertyDescriptor(wasm, "Memory");
  const instanceDescriptor = Object.getOwnPropertyDescriptor(wasm, "Instance");
  const NativeMemory = wasm.Memory;
  const memories = [];
  const seen = new WeakSet();
  let peakBytes = 0;

  function refresh() {
    let liveBytes = 0;
    let writeIndex = 0;
    for (const ref of memories) {
      const memory = ref.deref();
      if (!memory) continue;
      memories[writeIndex++] = ref;
      try {
        liveBytes += memory.buffer.byteLength;
      } catch {}
    }
    memories.length = writeIndex;
    if (liveBytes > peakBytes) peakBytes = liveBytes;
    return liveBytes;
  }

  function track(memory) {
    try {
      if (!(memory instanceof NativeMemory) || seen.has(memory)) return;
      seen.add(memory);
      memories.push(new WeakRef(memory));
      refresh();
    } catch {}
  }

  function inspect(value, visited = new WeakSet()) {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
    track(value);
    if (typeof value === "function" || visited.has(value)) return;
    visited.add(value);
    try {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      for (const descriptor of Object.values(descriptors)) {
        if ("value" in descriptor) inspect(descriptor.value, visited);
      }
    } catch {}
  }

  function preserveFunction(original, handlers) {
    return new Proxy(original, handlers);
  }

  function patchFunction(owner, key, handler) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (!descriptor || typeof descriptor.value !== "function") return;
    try {
      Object.defineProperty(owner, key, {
        ...descriptor,
        value: preserveFunction(descriptor.value, {
          apply(target, thisArg, args) {
            return handler(target, thisArg, args);
          },
        }),
      });
    } catch {}
  }

  function patchConstructor(key, descriptor, afterConstruct) {
    if (!descriptor || typeof descriptor.value !== "function") return;
    try {
      const original = descriptor.value;
      const wrapped = preserveFunction(original, {
        construct(target, args, newTarget) {
          const value = Reflect.construct(target, args, newTarget);
          afterConstruct(value, args);
          return value;
        },
      });
      Object.defineProperty(wasm, key, { ...descriptor, value: wrapped });
    } catch {}
  }

  function patchInstantiation(key) {
    patchFunction(wasm, key, (target, thisArg, args) => {
      const result = Reflect.apply(target, thisArg, args);
      try {
        inspect(args[1]);
        result.then((value) => {
          try {
            if (value) {
              const instance = value.instance || value;
              inspect(instance.exports);
            }
          } catch {}
        }, () => {});
      } catch {}
      return result;
    });
  }

  patchConstructor("Memory", memoryDescriptor, track);
  patchConstructor("Instance", instanceDescriptor, (instance, args) => {
    inspect(args[1]);
    try {
      inspect(instance.exports);
    } catch {}
  });
  patchInstantiation("instantiate");
  patchInstantiation("instantiateStreaming");

  patchFunction(NativeMemory.prototype, "grow", (target, thisArg, args) => {
    const result = Reflect.apply(target, thisArg, args);
    track(thisArg);
    refresh();
    return result;
  });

  return {
    snapshot() {
      return { liveBytes: refresh(), peakBytes };
    },
  };
}
