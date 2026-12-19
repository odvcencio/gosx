import type { ParsedSplatCloud } from './splat-ply.ts';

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
out vec4 vColor;
out vec2 vOffset;
out vec3 vConic;
vec3 rotateQuat(vec4 q, vec3 v) { return v + 2.0 * cross(q.yzw, cross(q.yzw, v) + q.x * v); }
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
  vColor = vec4(color.rgb, positionOpacity.w * color.a * opacityCompensation);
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

export function createWebGLSplatPass(gl: WebGL2RenderingContext, cloud: ParsedSplatCloud) {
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
  let lastDirection: [number, number, number] | null = null;
  let positionsDirty = true;
  const packCloud = (source: ParsedSplatCloud) => {
    for (let i = 0; i < source.count; i++) {
      const dst = i * 16;
      packed.set([source.positions[i*3], source.positions[i*3+1], source.positions[i*3+2], source.opacities[i]], dst);
      packed.set([source.scales[i*3], source.scales[i*3+1], source.scales[i*3+2], 1], dst+4);
      packed.set(source.quats.subarray(i*4, i*4+4), dst+8);
      packed.set([source.colors[i*3], source.colors[i*3+1], source.colors[i*3+2], 1], dst+12);
      order[i] = i;
    }
  };
  packCloud(cloud);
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
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, dataWidth, dataHeight, gl.RGBA, gl.FLOAT, new Float32Array(dataWidth * dataHeight * 4));
  gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, indexTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32UI, indexWidth, indexHeight, 0, gl.RED_INTEGER, gl.UNSIGNED_INT, new Uint32Array(indexWidth * indexHeight));
  const uploadPacked = () => { const upload = new Float32Array(dataWidth * dataHeight * 4); upload.set(packed); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dataTexture); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, dataWidth, dataHeight, gl.RGBA, gl.FLOAT, upload); };
  const uploadOrder = (values: Uint32Array, count: number) => {
    const upload = new Uint32Array(indexWidth * indexHeight); upload.set(values.subarray(0, count));
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, indexTexture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, indexWidth, indexHeight, gl.RED_INTEGER, gl.UNSIGNED_INT, upload);
  };
  uploadPacked();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,1,1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const uniforms = { view: uniform('view'), viewProj: uniform('viewProj'), focal: uniform('focal'), viewport: uniform('viewport'), data: uniform('splatData'), indices: uniform('sortedIndices'), dataWidth: uniform('dataWidth'), indexWidth: uniform('indexWidth') };
  return {
    render(camera: SplatCameraUniforms, indices?: Uint32Array) {
      gl.useProgram(program); gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, dataTexture);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, indexTexture);
      gl.uniform1i(uniforms.data, 0); gl.uniform1i(uniforms.indices, 1);
      gl.uniform1i(uniforms.dataWidth, dataWidth); gl.uniform1i(uniforms.indexWidth, indexWidth);
      gl.uniformMatrix4fv(uniforms.view, false, camera.view as Float32List);
      gl.uniformMatrix4fv(uniforms.viewProj, false, camera.viewProj as Float32List);
      gl.uniform2fv(uniforms.focal, camera.focal); gl.uniform2fv(uniforms.viewport, camera.viewport);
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
        const changed = positionsDirty || !lastDirection || direction[0]*lastDirection[0] + direction[1]*lastDirection[1] + direction[2]*lastDirection[2] < 0.999;
        if (changed) {
          for (let i = 0; i < activeCloud.count; i++) {
            const p = i * 3;
            depths[i] = -(view[2]!*activeCloud.positions[p]! + view[6]!*activeCloud.positions[p+1]! + view[10]!*activeCloud.positions[p+2]! + view[14]!);
          }
          let minDepth=Infinity,maxDepth=-Infinity;
          for(let i=0;i<activeCloud.count;i++){const depth=depths[i]!;if(depth<minDepth)minDepth=depth;if(depth>maxDepth)maxDepth=depth;}
          const range=maxDepth-minDepth||1, counts=new Uint32Array(65536);
          for(let i=0;i<activeCloud.count;i++){const key=65535-Math.max(0,Math.min(65535,Math.floor((depths[i]!-minDepth)/range*65535)));counts[key]++;}
          let cursor=0;for(let key=0;key<counts.length;key++){const n=counts[key]!;counts[key]=cursor;cursor+=n;}
          const sorted=new Uint32Array(activeCloud.count);
          for(let i=0;i<activeCloud.count;i++){const key=65535-Math.max(0,Math.min(65535,Math.floor((depths[i]!-minDepth)/range*65535)));sorted[counts[key]!] = i;counts[key]++;}
          order.set(sorted);
          lastDirection = direction; positionsDirty = false;
          uploadOrder(order, activeCloud.count);
        }
        drawCount = activeCloud.count;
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
      activeCloud = next; packCloud(next); positionsDirty = true;
      uploadPacked();
    },
    dispose() { gl.deleteBuffer(cornerBuffer); gl.deleteVertexArray(vao); gl.deleteTexture(dataTexture); gl.deleteTexture(indexTexture); gl.deleteProgram(program); },
  };
}
