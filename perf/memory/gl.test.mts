import test from "node:test";
import assert from "node:assert/strict";
import { installGLMeter } from "./gl.mts";

const enums = {
  ARRAY_BUFFER: 0x8892, ARRAY_BUFFER_BINDING: 0x8894,
  ELEMENT_ARRAY_BUFFER: 0x8893, ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
  COPY_READ_BUFFER: 0x8f36, COPY_READ_BUFFER_BINDING: 0x8f36,
  COPY_WRITE_BUFFER: 0x8f37, COPY_WRITE_BUFFER_BINDING: 0x8f37,
  PIXEL_PACK_BUFFER: 0x88eb, PIXEL_PACK_BUFFER_BINDING: 0x88ed,
  PIXEL_UNPACK_BUFFER: 0x88ec, PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
  TRANSFORM_FEEDBACK_BUFFER: 0x8c8e, TRANSFORM_FEEDBACK_BUFFER_BINDING: 0x8c8f,
  UNIFORM_BUFFER: 0x8a11, UNIFORM_BUFFER_BINDING: 0x8a28,
  TEXTURE_2D: 0x0de1, TEXTURE_BINDING_2D: 0x8069,
  TEXTURE_CUBE_MAP: 0x8513, TEXTURE_BINDING_CUBE_MAP: 0x8514,
  TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515, TEXTURE_CUBE_MAP_NEGATIVE_X: 0x8516,
  TEXTURE_CUBE_MAP_POSITIVE_Y: 0x8517, TEXTURE_CUBE_MAP_NEGATIVE_Y: 0x8518,
  TEXTURE_CUBE_MAP_POSITIVE_Z: 0x8519, TEXTURE_CUBE_MAP_NEGATIVE_Z: 0x851a,
  RENDERBUFFER: 0x8d41, RENDERBUFFER_BINDING: 0x8ca7,
  R8: 0x8229, RG8: 0x822b, RGB8: 0x8051, RGBA8: 0x8058,
  DEPTH_COMPONENT16: 0x81a5, DEPTH_COMPONENT24: 0x81a6, DEPTH_COMPONENT32F: 0x8cac,
  DEPTH24_STENCIL8: 0x88f0, DEPTH32F_STENCIL8: 0x8cad, STENCIL_INDEX8: 0x8d48,
  RGBA: 0x1908, RGB: 0x1907, RED: 0x1903, RG: 0x8227,
  UNSIGNED_BYTE: 0x1401, UNSIGNED_SHORT: 0x1403, UNSIGNED_INT: 0x1405,
  FLOAT: 0x1406, HALF_FLOAT: 0x140b,
  DEPTH_COMPONENT: 0x1902, DEPTH_STENCIL: 0x84f9,
  UNSIGNED_INT_24_8: 0x84fa, FLOAT_32_UNSIGNED_INT_24_8_REV: 0x8dad,
  RGB565: 0x8d62, RGBA4: 0x8056, RGB5_A1: 0x8057,
  R8_SNORM: 0x8f94, R8I: 0x8231, R8UI: 0x8232, R16F: 0x822d,
  R16I: 0x8233, R16UI: 0x8234, R32F: 0x822e, R32I: 0x8235, R32UI: 0x8236,
  RG8_SNORM: 0x8f95, RG8I: 0x8237, RG8UI: 0x8238, RG16F: 0x822f,
  RG16I: 0x8239, RG16UI: 0x823a, RG32F: 0x8230, RG32I: 0x823b, RG32UI: 0x823c,
  RGB8_SNORM: 0x8f96, SRGB8: 0x8c41, RGB8I: 0x8d8f, RGB8UI: 0x8d7d,
  RGB16F: 0x881b, RGB16I: 0x8d89, RGB16UI: 0x8d77,
  RGB32F: 0x8815, RGB32I: 0x8d83, RGB32UI: 0x8d71,
  RGB10_A2: 0x8059, RGB10_A2UI: 0x906f,
  R11F_G11F_B10F: 0x8c3a, RGB9_E5: 0x8c3d,
  SRGB8_ALPHA8: 0x8c43, RGBA8_SNORM: 0x8f97, RGBA8I: 0x8d8e, RGBA8UI: 0x8d7c,
  RGBA16F: 0x881a, RGBA16I: 0x8d88, RGBA16UI: 0x8d76,
  RGBA32F: 0x8814, RGBA32I: 0x8d82, RGBA32UI: 0x8d70,
  BYTE: 0x1400, SHORT: 0x1402, INT: 0x1404,
  UNSIGNED_SHORT_4_4_4_4: 0x8033, UNSIGNED_SHORT_5_5_5_1: 0x8034,
  UNSIGNED_SHORT_5_6_5: 0x8363, UNSIGNED_INT_2_10_10_10_REV: 0x8368,
  UNSIGNED_INT_10F_11F_11F_REV: 0x8c3b, UNSIGNED_INT_5_9_9_9_REV: 0x8c3e,
};

function harness() {
  class MockGL {
    constructor() {
      this.bindings = new Map();
      this.calls = [];
      this.listeners = new Map();
      this.canvas = {
        addEventListener: (name, listener) => this.listeners.set(name, listener),
      };
      this.extension = null;
    }
    getParameter(binding) { return this.bindings.get(binding) ?? null; }
    bufferData(...args) { this.calls.push(["bufferData", ...args]); return "buffer-return"; }
    texImage2D(...args) { this.calls.push(["texImage2D", ...args]); return "image-return"; }
    texStorage2D(...args) { this.calls.push(["texStorage2D", ...args]); return "storage-return"; }
    texImage3D(...args) { this.calls.push(["texImage3D", ...args]); return "image3d-return"; }
    texStorage3D(...args) { this.calls.push(["texStorage3D", ...args]); return "storage3d-return"; }
    renderbufferStorage(...args) { this.calls.push(["renderbufferStorage", ...args]); return "rb-return"; }
    renderbufferStorageMultisample(...args) { this.calls.push(["renderbufferStorageMultisample", ...args]); return "msaa-return"; }
    deleteBuffer(...args) { this.calls.push(["deleteBuffer", ...args]); return "delete-buffer-return"; }
    deleteTexture(...args) { this.calls.push(["deleteTexture", ...args]); return "delete-texture-return"; }
    deleteRenderbuffer(...args) { this.calls.push(["deleteRenderbuffer", ...args]); return "delete-rb-return"; }
    getExtension() { return this.extension; }
  }
  Object.assign(MockGL.prototype, enums);
  globalThis.WebGL2RenderingContext = MockGL;
  const meter = installGLMeter();
  return { gl: new MockGL(), meter };
}

const bind = (gl, binding, resource) => gl.bindings.set(binding, resource);

 test("tracks buffer allocation, resize, deletion and peak bytes", () => {
  const { gl, meter } = harness();
  const first = {};
  const second = {};
  bind(gl, gl.ARRAY_BUFFER_BINDING, first);
  assert.equal(gl.bufferData(gl.ARRAY_BUFFER, 12, 0), "buffer-return");
  assert.deepEqual(meter.snapshot(), { liveBytes: 12, peakBytes: 12 });
  gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(8), 0);
  gl.bufferData(gl.ARRAY_BUFFER, new Uint16Array(8), 0, 2, 3);
  assert.deepEqual(meter.snapshot(), { liveBytes: 6, peakBytes: 12 });
  bind(gl, gl.ARRAY_BUFFER_BINDING, second);
  gl.bufferData(gl.ARRAY_BUFFER, 20, 0);
  assert.deepEqual(meter.snapshot(), { liveBytes: 26, peakBytes: 26 });
  assert.equal(gl.deleteBuffer(first), "delete-buffer-return");
  assert.deepEqual(meter.snapshot(), { liveBytes: 20, peakBytes: 26 });
});

test("accounts texture redefinition, cube faces and all storage mip levels", () => {
  const { gl, meter } = harness();
  const texture = {};
  bind(gl, gl.TEXTURE_BINDING_CUBE_MAP, texture);
  assert.equal(gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X, 0, gl.RGBA8, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, null), "image-return");
  gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texImage2D(gl.TEXTURE_CUBE_MAP_NEGATIVE_X, 0, gl.RGBA8, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  assert.deepEqual(meter.snapshot(), { liveBytes: 80, peakBytes: 80 });

  const storageTexture = {};
  bind(gl, gl.TEXTURE_BINDING_CUBE_MAP, storageTexture);
  assert.equal(gl.texStorage2D(gl.TEXTURE_CUBE_MAP, 3, gl.RGBA8, 4, 4), "storage-return");
  assert.deepEqual(meter.snapshot(), { liveBytes: 584, peakBytes: 584 });
  gl.deleteTexture(texture);
  assert.deepEqual(meter.snapshot(), { liveBytes: 504, peakBytes: 584 });
});

test("handles source dimensions, renderbuffer resizing, depth formats and multisampling", () => {
  const { gl, meter } = harness();
  const texture = {};
  bind(gl, gl.TEXTURE_BINDING_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, { width: 7, height: 3 });
  assert.deepEqual(meter.snapshot(), { liveBytes: 21, peakBytes: 21 });

  const renderbuffer = {};
  bind(gl, gl.RENDERBUFFER_BINDING, renderbuffer);
  assert.equal(gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4, gl.DEPTH24_STENCIL8, 2, 2), "msaa-return");
  assert.deepEqual(meter.snapshot(), { liveBytes: 85, peakBytes: 85 });
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, 1, 1);
  assert.deepEqual(meter.snapshot(), { liveBytes: 23, peakBytes: 85 });
  gl.deleteRenderbuffer(renderbuffer);
  assert.deepEqual(meter.snapshot(), { liveBytes: 21, peakBytes: 85 });
});

test("releases tracked allocations on context loss and preserves extension return", () => {
  const { gl, meter } = harness();
  const buffer = {};
  bind(gl, gl.ARRAY_BUFFER_BINDING, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, 64, 0);
  gl.listeners.get("webglcontextlost")({});
  assert.deepEqual(meter.snapshot(), { liveBytes: 0, peakBytes: 64 });

  const nextBuffer = {};
  bind(gl, gl.ARRAY_BUFFER_BINDING, nextBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, 9, 0);
  const extension = { loseContext() { return "lost"; } };
  gl.extension = extension;
  assert.equal(gl.getExtension("WEBGL_lose_context"), extension);
  assert.equal(extension.loseContext(), "lost");
  assert.deepEqual(meter.snapshot(), { liveBytes: 0, peakBytes: 64 });
});

test("fails visibly for unsupported texture formats without consuming GL errors", () => {
  const { gl } = harness();
  bind(gl, gl.TEXTURE_BINDING_2D, {});
  assert.throws(() => gl.texImage2D(gl.TEXTURE_2D, 0, 0xdeadbeef, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, null), /unsupported WebGL2 format/);
  assert.equal(gl.calls.length, 0);
});

test("tracks texImage3D and texStorage3D allocations for 3D and 2D array textures", () => {
  const { gl, meter } = harness();
  gl.TEXTURE_3D = 0x806f;
  gl.TEXTURE_2D_ARRAY = 0x8c1a;
  gl.TEXTURE_BINDING_3D = 0x806a;
  gl.TEXTURE_BINDING_2D_ARRAY = 0x8c1d;
  const tex3d = {};
  const texArr = {};
  bind(gl, gl.TEXTURE_BINDING_3D, tex3d);
  gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA, 4, 4, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  assert.equal(meter.snapshot().liveBytes, 4 * 4 * 2 * 4);
  bind(gl, gl.TEXTURE_BINDING_2D_ARRAY, texArr);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 2, gl.RGBA8, 4, 4, 2);
  // level 0: 4*4*2*4 = 128, level 1: 2*2*2*4 = 32 (array depth stays constant)
  assert.equal(meter.snapshot().liveBytes, 128 + 128 + 32);
  gl.deleteTexture(tex3d);
  gl.deleteTexture(texArr);
  assert.equal(meter.snapshot().liveBytes, 0);
});
