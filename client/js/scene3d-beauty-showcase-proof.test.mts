import assert from "node:assert/strict";
import test from "node:test";
import zlib from "node:zlib";
import { createBeautyShaderManifest, encodePNG, pngCRC32 } from "../../scripts/scene3d-beauty-showcase-proof.mts";

test("beauty showcase PNG has valid chunks, header, and CRCs", () => {
  const width = 3;
  const height = 2;
  const pixels = Uint8Array.from([
    255, 12, 40, 255,  12, 240, 90, 255,  28, 42, 250, 255,
    20, 120, 220, 255, 240, 190, 32, 255,  60, 14, 110, 255,
  ]);
  const png = Buffer.from(encodePNG(width, height, pixels));
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(pngCRC32(Buffer.from("IEND", "ascii")), 0xae426082, "CRC32 uses the PNG polynomial and initialization");

  const chunks: { type: string; data: ReturnType<typeof Buffer.alloc> }[] = [];
  let offset = 8;
  while (offset < png.length) {
    assert.ok(offset + 12 <= png.length, "chunk header and CRC are present");
    const length = png.readUInt32BE(offset);
    const type = png.toString("ascii", offset + 4, offset + 8);
    const end = offset + 12 + length;
    assert.ok(end <= png.length, `${type} chunk is complete`);
    const expectedCRC = png.readUInt32BE(offset + 8 + length);
    assert.equal(pngCRC32(png.subarray(offset + 4, offset + 8 + length)), expectedCRC, `${type} CRC matches`);
    chunks.push({ type, data: png.subarray(offset + 8, offset + 8 + length) });
    offset = end;
  }
  assert.equal(offset, png.length);
  assert.deepEqual(chunks.map((chunk) => chunk.type), ["IHDR", "IDAT", "IEND"]);
  const ihdr = chunks[0]!.data;
  assert.equal(ihdr.readUInt32BE(0), width);
  assert.equal(ihdr.readUInt32BE(4), height);
  assert.deepEqual([...ihdr.subarray(8)], [8, 6, 0, 0, 0]);
  assert.equal(chunks[2]!.data.byteLength, 0);

  const raw = zlib.inflateSync(Buffer.concat(chunks.filter((chunk) => chunk.type === "IDAT").map((chunk) => chunk.data)));
  assert.equal(raw.byteLength, height * (1 + width * 4));
  const decoded = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    const sourceOffset = row * (1 + width * 4);
    assert.equal(raw[sourceOffset], 0, "encoder uses the PNG None row filter");
    decoded.set(raw.subarray(sourceOffset + 1, sourceOffset + 1 + width * 4), row * width * 4);
  }
  assert.deepEqual(decoded, pixels);
});

test("beauty shader manifest contains every Wave 43 shader and entry point", () => {
  const manifest = createBeautyShaderManifest();
  assert.deepEqual(manifest.map((shader) => shader.label), [
    "studio-ibl-generate",
    "studio-ibl-prefilter",
    "selena-curl-particles-compute",
    "selena-curl-particles-render",
    "planar-reflector-blur",
    "planar-reflector-composite",
    "transmission-dispersion",
    "selena-post-cinematic",
  ]);
  assert.equal(new Set(manifest.map((shader) => shader.label)).size, 8);
  for (const shader of manifest) {
    assert.ok(shader.code.trim().length > 0, `${shader.label} has WGSL source`);
    assert.ok(shader.code.includes(shader.entryPoint), `${shader.label} declares ${shader.entryPoint}`);
    if (shader.kind === "render") {
      assert.ok(shader.vertexEntryPoint, `${shader.label} declares a vertex entry point`);
      const vertexCode = shader.vertexCode ?? shader.code;
      assert.ok(vertexCode.includes(shader.vertexEntryPoint!), `${shader.label} vertex source contains ${shader.vertexEntryPoint}`);
    } else {
      assert.equal(shader.vertexEntryPoint, undefined);
    }
  }
  assert.deepEqual(manifest.filter((shader) => shader.kind === "compute").map((shader) => shader.label), [
    "studio-ibl-generate",
    "studio-ibl-prefilter",
    "selena-curl-particles-compute",
    "planar-reflector-blur",
  ]);
  const shaderSources = new Map(manifest.map((shader) => [shader.label, shader.code]));
  assert.match(shaderSources.get("studio-ibl-generate")!, /fn studioSoftbox/);
  assert.match(shaderSources.get("studio-ibl-generate")!, /cyclorama/);
  assert.match(shaderSources.get("planar-reflector-composite")!, /schlickFresnel/);
  assert.match(shaderSources.get("planar-reflector-composite")!, /radialEdgeFade/);
  assert.match(shaderSources.get("transmission-dispersion")!, /cauchyA/);
  assert.match(shaderSources.get("transmission-dispersion")!, /opticalThickness/);
  assert.match(shaderSources.get("selena-post-cinematic")!, /glowTopLeft/);
  assert.match(shaderSources.get("selena-post-cinematic")!, /warmHalation/);
  assert.match(shaderSources.get("selena-post-cinematic")!, /anamorphicStreak/);
  assert.match(shaderSources.get("selena-post-cinematic")!, /interleavedGradientNoise/);
});

test("PNG encoder rejects invalid dimensions and pixel lengths", () => {
  assert.throws(() => encodePNG(0, 1, new Uint8Array()), RangeError);
  assert.throws(() => encodePNG(1, 1, new Uint8Array(3)), RangeError);
});
