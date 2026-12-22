import type { ParsedSplatCloud } from './splat-ply.ts';
import { checkedSplatRange, packSplatRecords, type SplatPageRange } from './splat-records.ts';
import { splatEye } from './splat-settings.ts';
import { packSplatSHDense } from './splat-wgpu.ts';

export const SPLAT_GL_VERT = `#version 300 es
precision highp float;
precision highp int;
layout(location=0) in vec2 corner;
uniform mat4 view;
uniform mat4 viewProj;
uniform vec2 focal;
uniform vec2 viewport;
uniform highp sampler2D splatData;
uniform highp usampler2D sortedIndices;
uniform int dataWidth;
uniform int indexWidth;
uniform highp sampler2D shData;
uniform int shBands;
uniform int shWidth;
uniform vec3 camPos;
out vec4 vColor;
out vec2 vOffset;
out vec3 vConic;
vec3 rotateQuat(vec4 q, vec3 v) { return v + 2.0 * cross(q.yzw, cross(q.yzw, v) + q.x * v); }
// The spherical harmonics of SPLAT_RENDER_WGSL, one coefficient per texel.
vec3 shColor(int splatIndex, vec3 d, vec3 base) {
  if (shBands == 0) return base;
  float x = d.x, y = d.y, z = d.z;
  float basis[15] = float[15](-0.4886025*y, 0.4886025*z, -0.4886025*x,
    1.0925484*x*y, -1.0925484*y*z, 0.3153916*(3.0*z*z-1.0), -1.0925484*x*z, 0.5462742*(x*x-y*y),
    -0.5900436*y*(3.0*x*x-y*y), 2.8906114*x*y*z, -0.4570458*y*(5.0*z*z-1.0), 0.3731763*z*(5.0*z*z-3.0), -0.4570458*x*(5.0*z*z-1.0), 1.4453057*z*(x*x-y*y), -0.5900436*x*(x*x-3.0*y*y));
  int stride = shBands * (shBands + 2);
  vec3 result = base;
  for (int i = 0; i < stride; i++) {
    int texel = splatIndex * stride + i;
    result += texelFetch(shData, ivec2(texel % shWidth, texel / shWidth), 0).rgb * basis[i];
  }
  return max(result, vec3(0.0));
}
void main() {
  uint instanceIndex = uint(gl_InstanceID);
  uint splatIndex = texelFetch(sortedIndices, ivec2(int(instanceIndex % uint(indexWidth)), int(instanceIndex / uint(indexWidth))), 0).r;
  uint texelIndex = splatIndex * 4u;
  vec4 positionOpacity = texelFetch(splatData, ivec2(int(texelIndex % uint(dataWidth)), int(texelIndex / uint(dataWidth))), 0);
  vec4 scale = texelFetch(splatData, ivec2(int((texelIndex + 1u) % uint(dataWidth)), int((texelIndex + 1u) / uint(dataWidth))), 0);
  vec4 rotation = texelFetch(splatData, ivec2(int((texelIndex + 2u) % uint(dataWidth)), int((texelIndex + 2u) / uint(dataWidth))), 0);
  vec4 color = texelFetch(splatData, ivec2(int((texelIndex + 3u) % uint(dataWidth)), int((texelIndex + 3u) / uint(dataWidth))), 0);
  vec3 vc = (view * vec4(positionOpacity.xyz, 1.0)).xyz;
  vec4 clip = viewProj * vec4(positionOpacity.xyz, 1.0);
  if (vc.z >= -0.05 || clip.w <= 0.0001) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); vColor = vec4(0.0); return; }
  float z = max(abs(vc.z), 0.0001);
  vec4 q = normalize(rotation);
  vec3 r0 = rotateQuat(q, vec3(1.0,0.0,0.0));
  vec3 r1 = rotateQuat(q, vec3(0.0,1.0,0.0));
  vec3 r2 = rotateQuat(q, vec3(0.0,0.0,1.0));
  mat3 sigma = mat3(
    r0.x*r0*scale.x*scale.x + r1.x*r1*scale.y*scale.y + r2.x*r2*scale.z*scale.z,
    r0.y*r0*scale.x*scale.x + r1.y*r1*scale.y*scale.y + r2.y*r2*scale.z*scale.z,
    r0.z*r0*scale.x*scale.x + r1.z*r1*scale.y*scale.y + r2.z*r2*scale.z*scale.z);
  mat3 w = mat3(view[0].xyz, view[1].xyz, view[2].xyz);
  mat3 sv = w * sigma * transpose(w);
  mat3 j = mat3(vec3(focal.x/z,0.0,0.0), vec3(0.0,focal.y/z,0.0), vec3(focal.x*clamp(vc.x/z,-1.3*viewport.x/(2.0*focal.x),1.3*viewport.x/(2.0*focal.x))/z,focal.y*clamp(vc.y/z,-1.3*viewport.y/(2.0*focal.y),1.3*viewport.y/(2.0*focal.y))/z,0.0));
  mat3 cov = j * sv * transpose(j);
  float a0 = cov[0][0];
  float b = cov[1][0];
  float c0 = cov[1][1];
  float origDet = max(a0*c0-b*b, 0.000001);
  float a = a0 + 0.3;
  float c = c0 + 0.3;
  float det = max(a*c-b*b, 0.000001);
  float opacityCompensation = clamp(sqrt(origDet / det), 0.0, 1.0);
  float root = sqrt(max(0.0, 0.25*(a-c)*(a-c)+b*b));
  float l1 = max(0.3, 0.5*(a+c)+root);
  float l2 = max(0.3, 0.5*(a+c)-root);
  vec2 rawAxis = vec2(b, l1-a); float len2 = dot(rawAxis, rawAxis); vec2 axis1 = len2 > 1e-12 ? rawAxis * inversesqrt(len2) : vec2(1.0, 0.0);
  vec2 axis2 = vec2(-axis1.y,axis1.x);
  vec2 offset = 3.0 * (axis1*sqrt(l1)*corner.x + axis2*sqrt(l2)*corner.y);
  gl_Position = clip;
  gl_Position.xy += 2.0 * offset / viewport * clip.w;
  vec3 rgb = shColor(int(splatIndex), normalize(positionOpacity.xyz - camPos), color.rgb);
  vColor = vec4(rgb, positionOpacity.w * color.a * opacityCompensation);
  vOffset = offset;
  vConic = vec3(c/det,-b/det,a/det);
}`;

export const SPLAT_GL_FRAG = `#version 300 es
precision highp float;
in vec4 vColor;
in vec2 vOffset;
in vec3 vConic;
out vec4 outColor;
void main() {
  float q = vConic.x*vOffset.x*vOffset.x + 2.0*vConic.y*vOffset.x*vOffset.y + vConic.z*vOffset.y*vOffset.y;
  if (isnan(q) || isinf(q)) discard;
  float alpha = vColor.a * exp(-0.5*q);
  if (isnan(alpha) || isinf(alpha) || alpha < (1.0/255.0)) discard;
  outColor = vec4(vColor.rgb*alpha,alpha);
}`;

export interface SplatCameraUniforms {
  view: Float32Array | number[];
  viewProj: Float32Array | number[];
  focal: [number, number] | Float32Array;
  viewport: [number, number] | Float32Array;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Unable to create splat shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader) || 'Splat shader compilation failed';
    gl.deleteShader(shader);
    throw new Error(message);
  }
  return shader;
}

export function createWebGLSplatPass(gl: WebGL2RenderingContext, cloud: ParsedSplatCloud, streaming = false) {
  const vertex = compile(gl, gl.VERTEX_SHADER, SPLAT_GL_VERT);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, SPLAT_GL_FRAG);
  const program = gl.createProgram();
  if (!program) throw new Error('Unable to create splat program');
  gl.attachShader(program, vertex); gl.attachShader(program, fragment); gl.linkProgram(program);
  gl.deleteShader(vertex); gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'Splat program link failed');
  const vao = gl.createVertexArray(), cornerBuffer = gl.createBuffer();
  if (!vao || !cornerBuffer) throw new Error('Unable to create splat buffers');
  let activeCloud = cloud;
  const packed = new Float32Array(cloud.count * 16);
  const depths = new Float32Array(cloud.count), order = new Uint32Array(cloud.count);
  const buckets = new Uint32Array(65536);
  const visible = streaming ? new Uint32Array(cloud.count) : null;
  let visibleCount = streaming ? 0 : cloud.count;
  let lastDirection: [number, number, number] | null = null;
  let positionsDirty = true;
  if (!streaming) packSplatRecords(packed, cloud);
  const dataTexture = gl.createTexture(), indexTexture = gl.createTexture();
  if (!dataTexture || !indexTexture) throw new Error('Unable to create splat textures');
  const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  const dataWidth = Math.min(maxTextureSize, Math.max(1, cloud.count * 4));
  const dataHeight = Math.max(1, Math.ceil(cloud.count * 4 / dataWidth));
  const indexWidth = Math.min(maxTextureSize, Math.max(1, cloud.count));
  const indexHeight = Math.max(1, Math.ceil(cloud.count / indexWidth));
  if (dataHeight > maxTextureSize || indexHeight > maxTextureSize) throw new Error('WebGL splat cloud exceeds texture capacity');
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dataTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, dataWidth, dataHeight, 0, gl.RGBA, gl.FLOAT, null);

  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, indexTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, indexWidth, indexHeight, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, null);

  // A streamed pass holds degree 1 for every slot, as its pages do.
  let bands = streaming ? 1 : Math.min(3, Math.max(0, cloud.shBands | 0));
  const available = cloud.shRest && cloud.count ? Math.floor(cloud.shRest.length / cloud.count / 3) : 0;
  while (!streaming && bands && bands * (bands + 2) > available) bands--;
  // A cloud too large to hold its coefficients in one texture draws without them.
  while (bands && cloud.count * bands * (bands + 2) > maxTextureSize * maxTextureSize) bands--;
  const stride = bands * (bands + 2);
  const shTexture = stride ? gl.createTexture() : null;
  const shWidth = Math.max(1, Math.min(maxTextureSize, cloud.count * stride));
  if (stride) {
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, shTexture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB32F, shWidth, Math.ceil(cloud.count * stride / shWidth), 0, gl.RGB, gl.FLOAT, null);
  }

  // Offset is in source elements. A page with unaligned ends needs at
  // most three writes, and no padding or full-texture copy.
  const uploadRows = (src: Float32Array | Uint32Array, width: number, texel: number, length: number, channels: number, srcTexel = texel) => {
    const kind = channels === 4 ? gl.RGBA : channels === 3 ? gl.RGB : gl.RED_INTEGER, type = channels > 1 ? gl.FLOAT : gl.UNSIGNED_INT;
    while (length > 0) {
      const x = texel % width;
      const w = Math.min(length, width - x);
      const h = w === width ? Math.floor(length / width) : 1;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, Math.floor(texel / width), w, h, kind, type, src, srcTexel * channels);
      texel += w*h;
      srcTexel += w*h;
      length -= w*h;
    }
  };
  const uploadPacked = (start = 0, count = cloud.count) => {
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dataTexture);
    uploadRows(packed, dataWidth, start * 4, count * 4, 4);
  };
  const uploadSH = (next: ParsedSplatCloud, start = 0) => {
    const rest = next.shRest;
    if (!stride || !rest) return;
    const values = packSplatSHDense(rest, next.count, Math.floor(rest.length / next.count / 3), stride);
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, shTexture);
    uploadRows(values, shWidth, start * stride, next.count * stride, 3, 0);
  };
  const uploadOrder = (values: Uint32Array, count: number) => {
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, indexTexture);
    uploadRows(values, indexWidth, 0, count, 1);
  };
  if (!streaming) { uploadPacked(); uploadSH(cloud); }
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,1,1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const uniforms = { view: uniform('view'), viewProj: uniform('viewProj'), focal: uniform('focal'), viewport: uniform('viewport'), data: uniform('splatData'), indices: uniform('sortedIndices'), dataWidth: uniform('dataWidth'), indexWidth: uniform('indexWidth'), sh: uniform('shData'), shBands: uniform('shBands'), shWidth: uniform('shWidth'), camPos: uniform('camPos') };
  return {
    uploadPage(start: number, page: ParsedSplatCloud) {
      if (!visible) throw new Error('Splat pass is not streamed');
      checkedSplatRange(start, page.count, cloud.count);
      packSplatRecords(packed, page, start);
      uploadPacked(start, page.count);
      uploadSH(page, start);
      positionsDirty = true;
    },
    selectPages(ranges: readonly SplatPageRange[]) {
      if (!visible) throw new Error('Splat pass is not streamed');
      let n = 0;
      for (const {start, count} of ranges) {
        checkedSplatRange(start, count, cloud.count);
        if (n + count > cloud.count) throw new RangeError('Too many visible splats');
        for (let j = 0; j < count; j++) visible[n++] = start + j;
      }
      visibleCount = n;
      positionsDirty = true;
    },
    render(camera: SplatCameraUniforms, indices?: Uint32Array) {
      gl.useProgram(program); gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dataTexture);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, indexTexture);
      gl.uniform1i(uniforms.data, 0); gl.uniform1i(uniforms.indices, 1);
      gl.uniform1i(uniforms.dataWidth, dataWidth); gl.uniform1i(uniforms.indexWidth, indexWidth);
      gl.uniformMatrix4fv(uniforms.view, false, camera.view as Float32List);
      gl.uniformMatrix4fv(uniforms.viewProj, false, camera.viewProj as Float32List);
      gl.uniform2fv(uniforms.focal, camera.focal); gl.uniform2fv(uniforms.viewport, camera.viewport);
      // Also without coefficients: a texture left on this unit must not reach the sampler.
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, shTexture);
      gl.uniform1i(uniforms.sh, 2); gl.uniform1i(uniforms.shBands, bands); gl.uniform1i(uniforms.shWidth, shWidth);
      gl.uniform3fv(uniforms.camPos, splatEye(camera.view));
      gl.enable(gl.DEPTH_TEST); gl.depthMask(false); gl.depthFunc(gl.LEQUAL);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      let drawCount: number;
      if (indices) {
        drawCount = Math.min(indices.length, activeCloud.count);
        order.set(indices.subarray(0, drawCount));
        uploadOrder(order, drawCount);
        positionsDirty = true;
      } else {
        const view = camera.view;
        const direction: [number, number, number] = [view[2]!, view[6]!, view[10]!];
        const length = Math.hypot(...direction) || 1;
        direction[0] /= length; direction[1] /= length; direction[2] /= length;
        const changed = positionsDirty || !lastDirection || direction[0]*lastDirection[0] + direction[1]*lastDirection[1] + direction[2]*lastDirection[2] < 0.999999;
        if (changed) {
          let minDepth = Infinity, maxDepth = -Infinity;
          for (let i = 0; i < visibleCount; i++) {
            const at = (visible ? visible[i]! : i) * 16;
            const d = -(view[2]!*packed[at]! + view[6]!*packed[at+1]! + view[10]!*packed[at+2]!);
            depths[i] = d;
            // Compare quantized values so the extrema agree with the keys.
            minDepth = Math.min(minDepth, depths[i]!);
            maxDepth = Math.max(maxDepth, depths[i]!);
          }
          const factor = 65535 / (maxDepth - minDepth || 1);
          buckets.fill(0);
          for (let i = 0; i < visibleCount; i++) {
            const key = 65535 - Math.max(0, Math.min(65535, Math.floor((depths[i]! - minDepth) * factor)));
            depths[i] = key;
            buckets[key]!++;
          }
          let cursor = 0;
          for (let key = 0; key < buckets.length; key++) {
            const count = buckets[key]!;
            buckets[key] = cursor;
            cursor += count;
          }
          for (let i = 0; i < visibleCount; i++) {
            const key = depths[i]!;
            order[buckets[key]!++] = visible ? visible[i]! : i;
          }
          lastDirection = direction; positionsDirty = false;
          uploadOrder(order, visibleCount);
        }
        drawCount = visibleCount;
      }
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, drawCount);
      gl.bindVertexArray(null); gl.depthMask(true); gl.disable(gl.BLEND);
    },
    updatePositions(positions: Float32Array) {
      const count = Math.min(activeCloud.count, Math.floor(positions.length / 3));
      activeCloud.positions.set(positions.subarray(0, count * 3));
      for (let i = 0; i < count; i++) packed.set(positions.subarray(i*3, i*3+3), i*16);
      uploadPacked();
      positionsDirty = true;
    },
    updateCloud(next: ParsedSplatCloud) {
      if (next.count !== activeCloud.count) throw new Error('WebGL splat cloud count cannot change');
      activeCloud = next; packSplatRecords(packed, next); positionsDirty = true;
      uploadPacked();
    },
    dispose() { gl.deleteBuffer(cornerBuffer); gl.deleteVertexArray(vao); gl.deleteTexture(dataTexture); gl.deleteTexture(indexTexture); gl.deleteTexture(shTexture); gl.deleteProgram(program); },
  };
}
