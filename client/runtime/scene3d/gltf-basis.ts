// Basis source handles are attached to image records without changing their
// serialized glTF representation. Consumers can request GPU blocks lazily.
const basisKey = Symbol.for("gosx.scene3d.gltf.basis.v1");

type BasisTarget = "bc7" | "astc4x4" | "etc2rgba";
type BasisLevel = { width: number; height: number; blockColumns: number; blockRows: number; bytes: Uint8Array };
type BasisBlocks = { width: number; height: number; levels: BasisLevel[] };
type BasisSource = { id: number; width: number; height: number; mipCount: number; blocks(target: BasisTarget): BasisBlocks; fallbackPNG(): Promise<ArrayBuffer> };
type BasisReserve = (bytes: number) => () => void;

type BasisInfo = { width: number; height: number; mipCount: number };

const gltfBasisFormatValues: Record<BasisTarget | "rgba32", number> = {
  bc7: 6,       // BC7, Vulkan 145/146 (sRGB / linear)
  astc4x4: 10,  // ASTC 4x4, Vulkan 157/158 (sRGB / linear)
  etc2rgba: 1,  // ETC2 RGBA8, Vulkan 151/152 (sRGB / linear)
  rgba32: 13,   // Basis Universal cTFRGBA32
};

function gltfBasisFormat(module: any, target: BasisTarget | "rgba32"): number {
  if (target !== "bc7" && target !== "astc4x4" && target !== "etc2rgba" && target !== "rgba32")
    throw new Error("Unsupported Basis target");
  const expected = target === "bc7" ? 6 : target === "astc4x4" ? 10 : target === "etc2rgba" ? 1 : 13;
  const names: Record<BasisTarget | "rgba32", string[]> = {
    bc7: ["cTFBC7_RGBA", "cTFBC7", "cTFBC7_M6_OPAQUE_ONLY"],
    astc4x4: ["cTFASTC_4x4"],
    etc2rgba: ["cTFETC2_RGBA", "cTFETC2_RGBA8", "cTFETC2"],
    rgba32: ["cTFRGBA32"],
  };
  const formats = module?.transcoder_texture_format || module?.transcoderTextureFormat ||
    module?.TranscoderTextureFormat || module;
  for (const name of names[target]) {
    if (formats && name in formats && formats[name] !== expected)
      throw new Error("Incompatible Basis transcoder format " + name);
  }
  return expected;
}

function gltfBasisInspect(file: any): BasisInfo {
  if (!file || typeof file.isValid !== "function" || !file.isValid()) throw new Error("Invalid Basis KTX2 file");
  if (typeof file.getWidth !== "function" || typeof file.getHeight !== "function" ||
      typeof file.getLayers !== "function" || typeof file.getFaces !== "function" || typeof file.getLevels !== "function") {
    throw new Error("Unsupported Basis KTX2 file");
  }
  const width = file.getWidth(), height = file.getHeight();
  const layers = file.getLayers(), faces = file.getFaces(), mipCount = file.getLevels();
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0 ||
      width * height > 64 * 1024 * 1024 || layers !== 1 || faces !== 1 ||
      !Number.isSafeInteger(mipCount) || mipCount < 1) {
    throw new Error("Unsupported or oversized Basis KTX2 image");
  }
  const legalMipCount = Math.floor(Math.log2(Math.max(width, height))) + 1;
  if (mipCount > legalMipCount) throw new Error("Invalid Basis KTX2 mip count");
  return { width, height, mipCount };
}

function gltfBasisWithFile<T>(module: any, bytes: Uint8Array, use: (file: any, info: BasisInfo) => T): T {
  if (!module || typeof module.KTX2File !== "function") throw new Error("Basis KTX2 module is not initialized");
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Error("Invalid Basis KTX2 image bytes");
  const file = new module.KTX2File(bytes);
  try {
    const info = gltfBasisInspect(file);
    return use(file, info);
  } finally {
    if (file) {
      try { if (typeof file.close === "function") file.close(); }
      finally { if (typeof file.delete === "function") file.delete(); }
    }
  }
}

function gltfBasisDecodeRGBA(module: any, bytes: Uint8Array, reserve?: BasisReserve): { width: number; height: number; rgba: Uint8Array; release: () => void } {
  return gltfBasisWithFile(module, bytes, (file, info) => {
    if (typeof file.startTranscoding !== "function" || !file.startTranscoding()) throw new Error("Basis KTX2 transcoding could not start");
    const format = gltfBasisFormat(module, "rgba32");
    const byteLength = info.width * info.height * 4;
    if (typeof file.getImageTranscodedSizeInBytes !== "function" ||
        file.getImageTranscodedSizeInBytes(0, 0, 0, format) !== byteLength) {
      throw new Error("Invalid Basis KTX2 RGBA image size");
    }
    const release = reserve ? reserve(byteLength) : () => {};
    let success = false;
    try {
      const rgba = new Uint8Array(byteLength);
      if (typeof file.transcodeImage !== "function" || !file.transcodeImage(rgba, 0, 0, 0, format, 0, -1, -1)) {
        throw new Error("Basis KTX2 image transcoding failed");
      }
      success = true;
      return { width: info.width, height: info.height, rgba, release };
    } finally {
      if (!success) release();
    }
  });
}

// Decode one KTX2 image through an initialized Basis transcoder module. Keep
// this RGBA entry point for existing callers that do not request GPU blocks.
function gltfDecodeBasisImage(module: any, bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const { width, height, rgba } = gltfBasisDecodeRGBA(module, bytes);
  return { width, height, rgba };
}

function gltfDecodeBasisBlocks(module: any, bytes: Uint8Array, target: BasisTarget, reserve?: BasisReserve): BasisBlocks {
  const format = gltfBasisFormat(module, target);
  return gltfBasisWithFile(module, bytes, (file, info) => {
    if (typeof file.startTranscoding !== "function" || !file.startTranscoding()) throw new Error("Basis KTX2 transcoding could not start");
    if (typeof file.getImageTranscodedSizeInBytes !== "function" || typeof file.transcodeImage !== "function") {
      throw new Error("Unsupported Basis KTX2 transcoder");
    }

    // Preflight every level before reserving decoded memory or allocating any
    // output. Basis GPU targets are all 16-byte 4x4 blocks and retain alpha.
    const sizes: number[] = [];
    const dimensions: Array<{ width: number; height: number; blockColumns: number; blockRows: number }> = [];
    let totalBytes = 0;
    if (typeof file.getImageLevelInfo !== "function") throw new Error("Basis KTX2 mip metadata is unavailable");
    for (let level = 0; level < info.mipCount; level++) {
      const width = Math.max(1, Math.floor(info.width / Math.pow(2, level)));
      const height = Math.max(1, Math.floor(info.height / Math.pow(2, level)));
      const blockColumns = Math.ceil(width / 4), blockRows = Math.ceil(height / 4);
      const expectedBytes = blockColumns * blockRows * 16;
      const levelInfo = file.getImageLevelInfo(level, 0, 0);
      if (!levelInfo || levelInfo.width !== width || levelInfo.height !== height)
        throw new Error("Invalid Basis KTX2 mip dimensions");
      const reportedBytes = file.getImageTranscodedSizeInBytes(level, 0, 0, format);
      if (!Number.isSafeInteger(expectedBytes) || reportedBytes !== expectedBytes) {
        throw new Error("Invalid Basis KTX2 compressed mip size");
      }
      sizes.push(expectedBytes);
      dimensions.push({ width, height, blockColumns, blockRows });
      totalBytes += expectedBytes;
    }
    const release = reserve ? reserve(totalBytes) : () => {};
    let success = false;
    try {
      const levels: BasisLevel[] = [];
      for (let level = 0; level < info.mipCount; level++) {
        const bytesOut = new Uint8Array(sizes[level]);
        if (!file.transcodeImage(bytesOut, level, 0, 0, format, 0, -1, -1)) {
          throw new Error("Basis KTX2 compressed image transcoding failed");
        }
        levels.push({ ...dimensions[level], bytes: bytesOut });
      }
      success = true;
      return { width: info.width, height: info.height, levels };
    } finally {
      if (!success) release();
    }
  });
}

function gltfCreateBasisSource(
  module: any,
  bytes: Uint8Array,
  id: number,
  reserve?: BasisReserve,
  decodeRGBA?: () => Promise<{ width: number; height: number; rgba: Uint8Array; release: () => void }>,
): BasisSource {
  if (!Number.isSafeInteger(id) || id < 0) throw new Error("Invalid Basis source id");
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Error("Invalid Basis KTX2 image bytes");
  // Buffer-view bytes are commonly a subarray of the complete GLB. Copy only
  // this image slice so the source cannot retain the whole GLB allocation.
  const input = new Uint8Array(bytes);
  const info = gltfBasisWithFile(module, input, (_file, metadata) => metadata);
  const cache = new Map<BasisTarget, BasisBlocks>();
  let fallback: Promise<ArrayBuffer> | null = null;
  return {
    id,
    width: info.width,
    height: info.height,
    mipCount: info.mipCount,
    blocks(target: BasisTarget): BasisBlocks {
      if (target !== "bc7" && target !== "astc4x4" && target !== "etc2rgba") throw new Error("Unsupported Basis target");
      const cached = cache.get(target);
      if (cached) return cached;
      const result = gltfDecodeBasisBlocks(module, input, target, reserve);
      cache.set(target, result);
      return result;
    },
    fallbackPNG(): Promise<ArrayBuffer> {
      if (!fallback) {
        fallback = (async () => {
          const pixels = decodeRGBA ? await decodeRGBA() : gltfBasisDecodeRGBA(module, input, reserve);
          try { return await gltfBasisPNG(pixels); }
          finally { pixels.release(); }
        })().catch(error => {
          fallback = null;
          throw error;
        });
      }
      return fallback;
    },
  };
}

// Keep this function declaration available to gltf-codecs.ts, which owns the
// ordinary PNG fallback path and canvas lifecycle.
