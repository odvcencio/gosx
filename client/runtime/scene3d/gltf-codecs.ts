// An application supplies trusted module factories or a directory containing
// the decoder scripts and WASM files. Model data never selects executable code.
interface GLTFCodecs {
  baseURL?: string;
  nonce?: string;
  draco?: () => any;
  basis?: () => any;
}

const gltfCodecCache = new WeakMap<GLTFCodecs, Partial<Record<"draco" | "basis", Promise<any>>>>();

async function gltfInstantiateCodec(config: GLTFCodecs, kind: "draco" | "basis") {
  if (typeof config[kind] === "function") return config[kind]!();
  if (!config.baseURL) throw new Error("Missing " + kind + " decoder");
  const base = new URL(config.baseURL.replace(/\/?$/, "/"), document.baseURI);
  if (base.origin !== location.origin) throw new Error("glTF decoders require a same-origin directory");
  const draco = kind === "draco";
  const file = draco ? "draco_wasm_wrapper.js" : "basis_transcoder.js";
  const script = await window.__gosx.host.scripts.load({
    src: new URL(file, base).href,
    role: "scene3d-" + kind,
    nonce: (node: HTMLScriptElement) => {
      if (config.nonce) node.nonce = config.nonce;
      else if (typeof gosxApplyCurrentScriptNonce === "function") gosxApplyCurrentScriptNonce(node);
    },
    ready: (node: HTMLScriptElement) => node,
    failure: () => new Error("Could not load " + file),
  }) as HTMLScriptElement;
  try {
    const factory = (globalThis as any)[draco ? "DracoDecoderModule" : "BASIS"];
    if (typeof factory !== "function") throw new Error("Missing decoder factory in " + file);
    // The glTF build of Draco hard-codes an extra _gltf suffix even
    // when the distribution ships its binary as draco_decoder.wasm.
    const module = await factory({ locateFile: (path: string) =>
      new URL(draco && path === "draco_decoder_gltf.wasm" ? "draco_decoder.wasm" : path, base).href });
    if (!draco) module.initializeBasis();
    return module;
  } finally { script.remove(); }
}

// Concurrent loads share initialization. Cancellation belongs to the caller,
// so abandoning one model never cancels another model's decoder.
function gltfCodec(config: GLTFCodecs, kind: "draco" | "basis", signal: any) {
  let entry = gltfCodecCache.get(config);
  if (!entry) gltfCodecCache.set(config, entry = {});
  const shared = entry;
  const pending = shared[kind] ??= gltfInstantiateCodec(config, kind).catch(error => {
    delete shared[kind];
    throw error;
  });
  return gltfAwaitVariant(pending, signal);
}

function gltfCodecWorkerFactory(config: GLTFCodecs, kind: "draco" | "basis") {
  return {
    baseURL: !config[kind] && config.baseURL ? new URL(config.baseURL, document.baseURI).href : "",
    factory: typeof config[kind] === "function" ? config[kind]!.toString() : "",
  };
}

function gltfCodecWorkerHandler(kind: "draco" | "basis", output: "blocks" | "rgba" = "blocks"): string {
  if (kind === "draco") {
    return `return (${gltfDecodeDracoPrimitive.toString()})(module, new Uint8Array(task.bytes), task.ids, task.attributes, task.indices, task.accessors);`;
  }
  const functions = [gltfBasisFormat, gltfBasisInspect, gltfBasisWithFile, gltfBasisDecodeRGBA, gltfDecodeBasisBlocks];
  const helpers = functions.map((fn: any) => `const ${fn.name} = (${fn.toString()});`).join(String.fromCharCode(10));
  const decodeName = output === "rgba" ? gltfBasisDecodeRGBA.name : gltfDecodeBasisBlocks.name;
  const decode = output === "rgba"
    ? `return (() => { const pixels = ${decodeName}(module, new Uint8Array(task.bytes)); return { width: pixels.width, height: pixels.height, rgba: pixels.rgba }; })();`
    : `return ${decodeName}(module, new Uint8Array(task.bytes), task.target);`;
  return helpers + String.fromCharCode(10) + decode;
}

async function gltfCodecDecodeTask(
  kind: "draco" | "basis",
  task: any,
  config: GLTFCodecs,
  handlerSource: string,
  signal: any,
  decode: () => any,
): Promise<any> {
  const worker = (globalThis as any).__gosx_scene3d_gltf_worker;
  if (!worker || typeof worker.decodeCodecTask !== "function") return decode();
  return worker.decodeCodecTask(kind, task, {
    ...gltfCodecWorkerFactory(config, kind), handlerSource, signal, decode,
  });
}

// Feed the normal embedded image path. It owns URL lifetimes, sampler choices,
// and the sRGB/linear distinction between colour and data maps.
async function gltfBasisPNG(image: { width: number; height: number; rgba: Uint8Array }) {
  const { width, height, rgba } = image;
  const canvas: any = typeof OffscreenCanvas === "function"
    ? new OffscreenCanvas(width, height) : document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Cannot convert glTF Basis texture");
  try {
    const data = ctx.createImageData(width, height);
    data.data.set(rgba);
    ctx.putImageData(data, 0, 0);
    const blob = canvas.convertToBlob ? await canvas.convertToBlob({type:"image/png"}) :
      await new Promise<Blob>((resolve, reject) => canvas.toBlob((b: Blob | null) =>
        b ? resolve(b) : reject(new Error("Cannot encode glTF Basis texture")), "image/png"));
    return await blob.arrayBuffer();
  } finally { canvas.width = canvas.height = 0; }
}

async function gltfPrepareCodecs(parsed: any, base: string, config: GLTFCodecs | undefined, signal: any) {
  const doc = parsed.json;
  const required = (name: string) => doc.extensionsRequired?.includes(name);
  const draco = "KHR_draco_mesh_compression", basis = "KHR_texture_basisu";
  const images = new Map<number,number>();
  let buffers: any[] | undefined;
  let decoded = 0;
  function reserve(n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || decoded + n > 256 * 1024 * 1024)
      throw new Error("Decoded glTF codecs exceed 256 MiB");
    decoded += n;
    let active = true;
    return () => {
      if (active) { decoded -= n; active = false; }
    };
  }
  function charge(n: number) {
    reserve(n); // Successful outputs remain charged for the document lifetime.
  }
  function append(data: ArrayBuffer) {
    if (!buffers) {
      const b = parsed.binaryBuffer;
      parsed.binaryBuffer = buffers = Array.isArray(b) ? b.slice() : b == null ? [] : [b];
      doc.buffers ||= [];
      doc.bufferViews ||= [];
    }
    const buffer = buffers.length;
    buffers.push(data);
    doc.buffers.push({ byteLength: data.byteLength });
    return doc.bufferViews.push({ buffer, byteLength: data.byteLength }) - 1;
  }
  function bytes(index: number, owner: string) {
    const view = gltfResolveBufferView(doc, parsed.binaryBuffer, index, owner);
    return view.bytes.subarray(view.offset, view.offset + view.byteLength) as Uint8Array;
  }
  for (const mesh of doc.meshes || []) for (const prim of mesh.primitives || []) {
    const ext = gltfExtension(prim, "KHR_draco_mesh_compression");
    if (!ext) continue;
    gltfThrowIfAborted(signal);
    if (!config || !(config.draco || config.baseURL)) {
      const ids = Object.values(prim.attributes || {});
      if (prim.indices != null) ids.push(prim.indices);
      if (required(draco) || !ids.length || !ids.every((i: any) => doc.accessors?.[i]?.bufferView != null))
        gltfRejectCompressedPrimitive(prim);
    } else {
      if ((prim.mode ?? 4) !== 4) throw new Error(draco + " requires triangle primitives");
      const input = bytes(ext.bufferView, draco);
      const module = await gltfCodec(config, "draco", signal);
      gltfThrowIfAborted(signal);
      const results = await gltfCodecDecodeTask("draco", {
        bytes: new Uint8Array(input), ids: ext.attributes, attributes: prim.attributes,
        indices: prim.indices, accessors: doc.accessors,
      }, config, gltfCodecWorkerHandler("draco"), signal,
      () => gltfDecodeDracoPrimitive(module, input, ext.attributes, prim.attributes, prim.indices, doc.accessors));
      for (const result of results) {
        charge(result.data.byteLength);
        const acc = doc.accessors[result.accessor];
        acc.bufferView = append(result.data.buffer as ArrayBuffer);
        acc.byteOffset = 0;
      }
    }
    delete prim.extensions[draco];
  }
  for (const texture of doc.textures || []) {
    const ext = gltfExtension(texture, "KHR_texture_basisu");
    if (!ext) continue;
    if (!config || !(config.basis || config.baseURL)) {
      if (required(basis)) throw new Error(basis + " requires a configured Basis decoder");
      continue;
    }
    const id = ext.source, image = doc.images?.[id];
    if (!Number.isInteger(id) || !image) throw new Error(basis + " references a missing image");
    if (!images.has(id)) {
      gltfThrowIfAborted(signal);
      const input = image.bufferView != null ? bytes(image.bufferView, basis) :
        new Uint8Array(await (await gltfFetchModelResource(new URL(image.uri, base).href, basis, signal)).arrayBuffer());
      const module = await gltfCodec(config, "basis", signal);
      gltfThrowIfAborted(signal);
      const decodeRGBA = async () => {
        const pixels = await gltfCodecDecodeTask("basis", { bytes: new Uint8Array(input) }, config,
          gltfCodecWorkerHandler("basis", "rgba"), signal, () => gltfBasisDecodeRGBA(module, input, reserve));
        if (typeof pixels.release === "function") return pixels;
        const release = reserve(pixels.rgba.byteLength);
        return { ...pixels, release };
      };
      const source = gltfCreateBasisSource(module, input, id, reserve, decodeRGBA);
      (image as any)[basisKey] = source;
      images.set(id, id);
    }
    texture.source = images.get(id);
    delete texture.extensions[basis];
  }
}
