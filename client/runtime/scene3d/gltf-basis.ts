// Decode one KTX2 image through an initialized Basis transcoder module.
function gltfDecodeBasisImage(module: any, bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (!module || typeof module.KTX2File !== "function") throw new Error("Basis KTX2 module is not initialized");
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Error("Invalid Basis KTX2 image bytes");

  const file = new module.KTX2File(bytes);
  try {
    if (!file || typeof file.isValid !== "function" || !file.isValid()) throw new Error("Invalid Basis KTX2 file");
    const width = file.getWidth(), height = file.getHeight();
    if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0 ||
        width * height > 64 * 1024 * 1024 || file.getLayers() > 1 || file.getFaces() !== 1 || file.getLevels() < 1) {
      throw new Error("Unsupported or oversized Basis KTX2 image");
    }
    if (!file.startTranscoding()) throw new Error("Basis KTX2 transcoding could not start");

    const rgba32 = 13; // Basis Universal transcoder_texture_format::cTFRGBA32
    const byteLength = file.getImageTranscodedSizeInBytes(0, 0, 0, rgba32);
    if (!Number.isSafeInteger(byteLength) || byteLength !== width * height * 4) {
      throw new Error("Invalid Basis KTX2 RGBA image size");
    }
    const rgba = new Uint8Array(byteLength);
    if (!file.transcodeImage(rgba, 0, 0, 0, rgba32, 0, -1, -1)) {
      throw new Error("Basis KTX2 image transcoding failed");
    }
    return { width, height, rgba };
  } finally {
    if (file) {
      try { if (typeof file.close === "function") file.close(); }
      finally { if (typeof file.delete === "function") file.delete(); }
    }
  }
}
