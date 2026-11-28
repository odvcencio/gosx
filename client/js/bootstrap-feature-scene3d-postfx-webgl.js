(function(){"use strict";var G=window.__gosx_scene3d_api;if(!G){console.warn("[gosx] scene3d-postfx-webgl chunk loaded without main scene3d bundle");return}var d=G.sceneNumber||function(e,o){var t=Number(e);return Number.isFinite(t)?t:o},k=G.sceneMat4MultiplyInto,oe=G.SCENE_POST_CUSTOM_POST||"customPost",q,Y,W,P,j,S,Z,K,H,A,Q,D;function $(e){e&&(q=e.SCENE_POST_VIEW_POSITION_GLSL,Y=e.createSceneFullscreenQuad,W=e.createScenePostFBO,P=e.createScenePostProgram,j=e.disposeScenePostFBO,S=e.drawSceneFullscreenQuad,Z=e.objectIsSkinned,K=e.sceneInvertOrthonormalView,H=e.scenePBRCreateProgramInfo,A=e.scenePBRProgramReady,Q=e.scenePBRRenderTruth,D=e.sceneWaterUniformLocation)}function ne(){return`#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform sampler2D u_history;
uniform sampler2D u_historyDepth;
uniform sampler2D u_velocity;
uniform mat4 u_inverseView;
uniform mat4 u_previousView;
uniform mat4 u_previousProjection;
uniform vec4 u_temporalParams;
uniform vec4 u_temporalJitter;
uniform vec4 u_motion;
uniform vec4 u_ocean;
uniform vec4 u_pools[4];
out vec4 fragColor;
${q}
vec3 toYCoCg(vec3 c) { return vec3(dot(c, vec3(0.25, 0.5, 0.25)), c.r * 0.5 - c.b * 0.5, -c.r * 0.25 + c.g * 0.5 - c.b * 0.25); }
vec3 fromYCoCg(vec3 c) { return vec3(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z); }
bool waterAt(vec3 world) {
    if (u_ocean.z > 0.5 && abs(world.y - u_ocean.x) <= u_ocean.y) return true;
    for (int k = 0; k < 4; k++) {
        vec4 pool = u_pools[k];
        if (pool.w > 0.5 && abs(world.x) <= pool.x && abs(world.z) <= pool.y && abs(world.y) <= pool.z) return true;
    }
    return false;
}
void main() {
    vec4 current = texture(u_texture, v_uv);
    float depth = texture(u_depthTexture, v_uv).r;
    vec2 texel = 1.0 / vec2(textureSize(u_texture, 0));
    if (u_temporalParams.w < 0.5) { fragColor = current; return; }
    float nearDepth = depth, farDepth = depth;
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
        float d = texture(u_depthTexture, v_uv + vec2(x, y) * texel).r;
        nearDepth = min(nearDepth, d); farDepth = max(farDepth, d);
    }
    if (nearDepth >= 0.999999) { fragColor = current; return; }
    bool coverageEdge = farDepth >= 0.999999;
    if (coverageEdge) depth = nearDepth;
    vec3 viewPosition = postViewPosition(v_uv, depth);
    vec4 world = u_inverseView * vec4(viewPosition, 1);
    vec4 previousPosition = u_previousView * world;
    vec4 clip = u_previousProjection * previousPosition;
    if (clip.w <= 0.0) { fragColor = current; return; }
    vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
    bool mover = false;
    float maskReactive = 0.0;
    if (u_motion.x > 0.5) {
        vec4 velocity = texture(u_velocity, v_uv);
        if (velocity.a > 0.5 && velocity.a < 1.5 && abs(velocity.b + viewPosition.z) <= 0.02 * abs(viewPosition.z) + 0.02) { uv = v_uv + velocity.xy; mover = true; }
        if (velocity.a > 1.5) maskReactive = 1.0;
    }
    if (any(lessThan(uv, vec2(0))) || any(greaterThan(uv, vec2(1)))) { fragColor = current; return; }
    if (!mover) {
        float oldDepth = texture(u_historyDepth, uv).r;
        if (coverageEdge) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++)
            oldDepth = min(oldDepth, texture(u_historyDepth, uv + vec2(x, y) * texel).r);
        oldDepth = oldDepth * 2.0 - 1.0;
        float oldZ = (u_previousProjection[3][2] - oldDepth * u_previousProjection[3][3]) /
                     (oldDepth * u_previousProjection[2][3] - u_previousProjection[2][2]);
        if (abs(oldZ - previousPosition.z) > u_temporalParams.z * max(1.0, abs(previousPosition.z))) { fragColor = current; return; }
    }
    vec4 low = vec4(1e20), high = vec4(-1e20), mean = vec4(0), square = vec4(0);
    for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
        vec4 sampleColor = texture(u_texture, v_uv + vec2(x, y) * texel);
        vec4 c = vec4(toYCoCg(sampleColor.rgb), sampleColor.a);
        low = min(low, c); high = max(high, c); mean += c / 9.0; square += c * c / 9.0;
    }
    vec4 sigma = sqrt(max(vec4(0), square - mean * mean));
    low = max(low, mean - sigma * u_temporalParams.y);
    high = min(high, mean + sigma * u_temporalParams.y);
    vec2 historyUV = coverageEdge ? uv + u_temporalJitter.xy - u_temporalJitter.zw : uv;
    if (any(lessThan(historyUV, vec2(0))) || any(greaterThan(historyUV, vec2(1)))) { fragColor = current; return; }
    vec4 historySample = texture(u_history, historyUV);
    vec4 bounded = clamp(vec4(toYCoCg(historySample.rgb), historySample.a), low, high);
    vec3 history = fromYCoCg(bounded.rgb);
    float motion = length((historyUV - v_uv) / texel);
    float change = abs(toYCoCg(history).x - toYCoCg(current.rgb).x);
    float reactive = max(maskReactive, waterAt(world.xyz) ? 0.75 : 0.0);
    float weight = u_temporalParams.x * exp(-motion * 0.05) / (coverageEdge ? 1.0 : 1.0 + change * 8.0) * (1.0 - reactive * 0.85);
    fragColor = vec4(mix(current.rgb, history, weight), mix(current.a, bounded.a, weight));
}`}const ie=`
layout(location=0) in vec3 a_position;
layout(location=1) in vec4 a_joints;
layout(location=2) in vec4 a_weights;
uniform mat4 u_current;
uniform mat4 u_previous;
#ifdef GOSX_SKINNED
uniform mat4 u_joints[64];
uniform mat4 u_previousJoints[64];
#endif
out vec4 v_current;
out vec4 v_previous;
void main() {
    vec4 p = vec4(a_position, 1.0), q = p;
#ifdef GOSX_SKINNED
    ivec4 j = ivec4(a_joints);
    p = (a_weights.x * u_joints[j.x] + a_weights.y * u_joints[j.y] + a_weights.z * u_joints[j.z] + a_weights.w * u_joints[j.w]) * p;
    q = (a_weights.x * u_previousJoints[j.x] + a_weights.y * u_previousJoints[j.y] + a_weights.z * u_previousJoints[j.z] + a_weights.w * u_previousJoints[j.w]) * q;
#endif
    v_current = u_current * p;
    v_previous = u_previous * q;
    gl_Position = v_current;
}`,ee=`#version 300 es
precision highp float;
in vec4 v_current;
in vec4 v_previous;
out vec4 fragColor;
void main() { fragColor = vec4((v_previous.xy / v_previous.w - v_current.xy / v_current.w) * 0.5, v_current.w, 1.0); }`;function ue(e,o){var t=e&&e.environment&&e.environment.ocean;o[0]=t?d(t.level,0):0,o[1]=t?Math.max(.05,d(t.waveHeight,.8)*.75):0,o[2]=t?1:0,o[3]=0;for(var r=Array.isArray(e&&e.waterSystems)?e.waterSystems:[],n=0;n<4;n++){var i=r[n],u=4+n*4;o[u]=i?Math.max(.001,d(i.poolWidth,1)):0,o[u+1]=i?Math.max(.001,d(i.poolLength,1)):0,o[u+2]=i?.2*Math.max(.001,d(i.poolHeight,1))+.02:0,o[u+3]=i?1:0}}function se(e,o){var t=e.gl,r=o?"skinned":"rigid";if(e.programs[r]!==void 0)return e.programs[r];if(o&&!(t.getParameter(t.MAX_VERTEX_UNIFORM_VECTORS)>=528))return e.programs[r]=null;var n=`#version 300 es
`+(o?`#define GOSX_SKINNED 1
`:"")+ie;return e.programs[r]=H(t,n,ee,"Motion vector shader",function(i){return{uniforms:{current:t.getUniformLocation(i,"u_current"),previous:t.getUniformLocation(i,"u_previous"),joints:t.getUniformLocation(i,"u_joints[0]"),previousJoints:t.getUniformLocation(i,"u_previousJoints[0]")}}})}function re(e){var o=e.gl,t=e.target;t&&(o.deleteFramebuffer(t.fbo),o.deleteTexture(t.texture),o.deleteRenderbuffer(t.depth)),e.target=null,e.width=e.height=0}function ce(e,o,t){if(e.target&&e.width===o&&e.height===t)return e.target;re(e);var r=e.gl,n=r.createTexture(),i=r.createRenderbuffer(),u=r.createFramebuffer();e.width=o,e.height=t,r.bindTexture(r.TEXTURE_2D,n),r.texStorage2D(r.TEXTURE_2D,1,r.RGBA16F,o,t);for(var a of[r.TEXTURE_MIN_FILTER,r.TEXTURE_MAG_FILTER])r.texParameteri(r.TEXTURE_2D,a,r.NEAREST);for(var s of[r.TEXTURE_WRAP_S,r.TEXTURE_WRAP_T])r.texParameteri(r.TEXTURE_2D,s,r.CLAMP_TO_EDGE);return r.bindRenderbuffer(r.RENDERBUFFER,i),r.renderbufferStorage(r.RENDERBUFFER,r.DEPTH_COMPONENT24,o,t),r.bindFramebuffer(r.FRAMEBUFFER,u),r.framebufferTexture2D(r.FRAMEBUFFER,r.COLOR_ATTACHMENT0,r.TEXTURE_2D,n,0),r.framebufferRenderbuffer(r.FRAMEBUFFER,r.DEPTH_ATTACHMENT,r.RENDERBUFFER,i),e.target={texture:n,depth:i,fbo:u}}function fe(e,o,t,r){var n=r?Math.min(r.length,1024):0,i=e.records.get(o.id);if(!i)return e.records.set(o.id,{model:Float32Array.from(Array.prototype.slice.call(t,0,16)),previous:new Float32Array(16),joints:r?r.slice(0,n):null,previousJoints:null,seen:e.frame}),null;i.seen=e.frame,i.previous.set(i.model);for(var u=0;u<16;u++)i.model[u]=t[u];var a=i.previous.some(function(v,c){return v!==i.model[c]});if(!r)return i.previousJoints=null,a?i:null;var s=i.previousJoints&&i.previousJoints.length===n?i.previousJoints:new Float32Array(n);return i.previousJoints=i.joints&&i.joints.length===n?i.joints:r.slice(0,n),s.set(r.subarray(0,n)),i.joints=s,a||i.joints.some(function(v,c){return v!==i.previousJoints[c]})?i:null}function ve(e,o){var t=[];e.frame+=1;for(var r=0;r<o.length;r++){var n=o[r];if(!(!n||n.viewCulled||!n.id||!n.directVertices)){var i=Z(n)&&n.skin.jointMatrices instanceof Float32Array&&n.skin.jointMatrices.length>=16?n.skin.jointMatrices:null;if(!(!n.retainedGeometry&&!i)){var u=fe(e,n,n.modelMatrix&&n.modelMatrix.length>=16?n.modelMatrix:be,i);u&&t.push({obj:n,record:u})}}}return e.records.forEach(function(a,s){a.seen!==e.frame&&e.records.delete(s)}),t}const le=`
layout(location=0) in vec3 a_position;
layout(location=1) in vec4 a_c0;
layout(location=2) in vec4 a_c1;
layout(location=3) in vec4 a_c2;
layout(location=4) in vec4 a_c3;
layout(location=5) in vec4 a_p0;
layout(location=6) in vec4 a_p1;
layout(location=7) in vec4 a_p2;
layout(location=8) in vec4 a_p3;
uniform mat4 u_current;
uniform mat4 u_previous;
out vec4 v_current;
out vec4 v_previous;
void main() {
    vec4 p = vec4(a_position, 1.0);
    v_current = u_current * (mat4(a_c0, a_c1, a_c2, a_c3) * p);
    v_previous = u_previous * (mat4(a_p0, a_p1, a_p2, a_p3) * p);
    gl_Position = v_current;
}`,_e=`#version 300 es
precision highp float;
precision highp sampler2D;
in vec4 v_current;
in vec4 v_previous;
uniform sampler2D u_sceneDepth;
out vec4 fragColor;
void main() {
    if (gl_FragCoord.z > texelFetch(u_sceneDepth, ivec2(gl_FragCoord.xy), 0).r) discard;
    fragColor = vec4(0.0, 0.0, 0.0, 2.0);
}`;function te(e,o){var t=e.gl,r="instanced-"+o;if(e.programs[r]!==void 0)return e.programs[r];var n=o==="mask"?_e:ee;return e.programs[r]=H(t,`#version 300 es
`+le,n,"Instanced motion vector shader",function(i){return{uniforms:{current:t.getUniformLocation(i,"u_current"),previous:t.getUniformLocation(i,"u_previous"),sceneDepth:t.getUniformLocation(i,"u_sceneDepth")}}})}function pe(e,o,t,r,n){if(!r||!r.transforms||r.viewCulled)return null;var i=d(r.instanceCount,d(r.count,0)),u=i>0?e.geometry(r):null;if(!u||u.vertexCount<=0)return null;r._cachedTransforms||(r._cachedTransforms=e.prepare(e.owner(r,n),r.transforms));var a=r._cachedTransforms;if(i=a?Math.min(i,e.capacity(a,16)):0,i<=0)return null;var s=Array.isArray(t.materials)?t.materials:[],v=s[d(r.materialIndex,0)]||(r.color?{color:r.color,roughness:d(r.roughness,.5),metalness:d(r.metalness,0)}:null);return{count:i,matrices:a,vertexCount:u.vertexCount,blended:e.renderPass(r,v)!=="opaque",bindPositions:function(c){return e.bindPositions(c,u.positions,3,[0,0,0])},bindMatrices:function(c,l,m){o.bindBuffer(o.ARRAY_BUFFER,e.upload(r,n,c,m)),e.bindMatrices(l)},finish:function(c){e.finish({instanceMatrix:c})}}}function me(e,o,t,r){var n=Array.isArray(o&&o.instancedMeshes)?o.instancedMeshes:[],i=[],u=new Set;e.untracked=0;for(var a=0;a<n.length;a++){var s=t&&t.instanced?pe(t.instanced,e.gl,o,n[a],a):null,v=n[a]&&n[a].id||"index:"+a;if(s){u.add(v);var c=e.instanced.get(v),l=s.count,m=s.matrices;if(!c){e.instanced.set(v,{data:new Float32Array(m.subarray(0,l*16)),count:l});continue}for(var _=c.count!==l,f=0,p=Math.min(c.count,l)*16;!_&&f<p;f++)_=c.data[f]!==m[f];if(_){if(r){var E=new Float32Array(l*16);E.set(m.subarray(0,l*16)),E.set(c.data.subarray(0,Math.min(c.count,l)*16)),i.push({mesh:n[a],info:s,previous:E,id:v})}else e.untracked+=1;c.data=new Float32Array(m.subarray(0,l*16)),c.count=l}}}return e.instanced.forEach(function(y,x){u.has(x)||e.instanced.delete(x)}),i}function de(e,o,t){var r=e.gl,n=0,i=te(e,"velocity"),u=te(e,"mask");e.instancedVelocityDraws=0,e.instancedMaskDraws=0,e.maskDrawn=!1;for(var a=0;a<2;a++){var s=a===0?i:u;if(!(!s||!A(r,s.program))){a===1&&(e.maskDrawn=!0,r.disable(r.DEPTH_TEST),r.depthMask(!1),r.enable(r.BLEND),r.blendEquationSeparate(r.FUNC_ADD,r.MAX),r.blendFuncSeparate(r.ZERO,r.ONE,r.ONE,r.ONE),r.activeTexture(r.TEXTURE0+5),r.bindTexture(r.TEXTURE_2D,t)),r.useProgram(s.program),r.uniformMatrix4fv(s.uniforms.current,!1,e.currentVP),r.uniformMatrix4fv(s.uniforms.previous,!1,e.previousVP),a===1&&r.uniform1i(s.uniforms.sceneDepth,5);for(var v=0;v<o.length;v++){var c=o[v],l=c.info.blended===!0;l!==(a===1)||a===1&&!t||c.info.bindPositions(0)<=0||(c.info.bindMatrices("transforms",1,c.info.matrices),a===0&&c.info.bindMatrices("previousTransforms",5,c.previous),r.drawArraysInstanced(r.TRIANGLES,0,c.info.vertexCount,c.info.count),c.info.finish(1),a===0&&c.info.finish(5),a===0?e.instancedVelocityDraws+=1:e.instancedMaskDraws+=1,n+=1)}}}return n}function Ee(e,o,t){var r=e.gl,n=o.obj,i=o.record,u=!!i.previousJoints,a=se(e,u),s=Math.max(0,Math.floor(d(n.vertexCount,0)));if(!a||!A(r,a.program)||!t.attribute(n,"positions",0,3,t.data(n.vertices,"positions",s,3))||u&&!(t.attribute(n,"joints",1,4,t.data(n.vertices,"joints",s,4))&&t.attribute(n,"weights",2,4,t.data(n.vertices,"weights",s,4))))return!1;r.useProgram(a.program),k(e.current,e.currentVP,i.model),k(e.previous,e.previousVP,i.previous),r.uniformMatrix4fv(a.uniforms.current,!1,e.current),r.uniformMatrix4fv(a.uniforms.previous,!1,e.previous),u&&(r.uniformMatrix4fv(a.uniforms.joints,!1,i.joints),r.uniformMatrix4fv(a.uniforms.previousJoints,!1,i.previousJoints));var v=t.indices(n);return v>0?r.drawElements(r.TRIANGLES,v,r.UNSIGNED_INT,0):r.drawArrays(r.TRIANGLES,0,s),!0}function xe(e,o,t){var r=typeof window<"u"?window:null,n=e.gl;if(!(!r||r.__gosx_scene3d_webgl_taa_readback!==!0||r.__gosx_scene3d_render_truth!==!0||!n.canvas||!n.canvas.parentNode)){r.__gosx_scene3d_webgl_taa_readback=!1;var i=new Float32Array(o*t*4),u="float read";if(n.readPixels(0,0,o,t,n.RGBA,n.FLOAT,i),n.getError()!==n.NO_ERROR){var a=new Uint16Array(o*t*4),s=function(m){var _=m>>10&31,f=m&1023,p=m&32768?-1:1;return _===0?p*f*5960464477539063e-23:_===31?f?NaN:p*(1/0):p*Math.pow(2,_-15)*(1+f/1024)};n.readPixels(0,0,o,t,n.RGBA,n.HALF_FLOAT,a),u=n.getError()===n.NO_ERROR?"half-float fallback":"failed";for(var v=0;v<a.length;v++)i[v]=s(a[v])}for(var c=new Float32Array(o*t*4),l=0;l<t;l++)c.set(i.subarray(l*o*4,(l+1)*o*4),(t-1-l)*o*4);n.canvas.parentNode.__gosxScene3DWebGLTAAReadback={frame:e.frame,width:o,height:t,format:"rgba16float",rowsTopFirst:!0,read:u,jitterPx:e.jitterPx,data:c,channels:{r:"uv x offset, previous frame minus this frame (x grows rightward)",g:"uv y offset, previous frame minus this frame (y grows upward, as the texture is addressed)",b:"clip w of the moving surface",a:"1 a mover's vector, 2 the reactive mask, 0 nothing drawn"}}}}function Te(e,o,t,r,n,i,u){var a=e.gl,s=ce(e,r,n),v=0,c=a.isEnabled(a.BLEND),l=a.isEnabled(a.CULL_FACE),m=a.isEnabled(a.DEPTH_TEST);a.bindFramebuffer(a.FRAMEBUFFER,s.fbo),a.viewport(0,0,r,n),a.disable(a.BLEND),a.disable(a.CULL_FACE),a.enable(a.DEPTH_TEST),a.depthFunc(a.LESS),a.depthMask(!0),a.clearColor(0,0,0,0),a.clearDepth(1),a.clear(a.COLOR_BUFFER_BIT|a.DEPTH_BUFFER_BIT),e.vao||(e.vao=a.createVertexArray()),a.bindVertexArray(e.vao);for(var _=0;_<o.length;_++)Ee(e,o[_],t)&&(v+=1);return i.length&&(v+=de(e,i,u)),xe(e,r,n),a.bindVertexArray(null),c?a.enable(a.BLEND):a.disable(a.BLEND),e.maskDrawn&&(a.blendEquationSeparate(a.FUNC_ADD,a.FUNC_ADD),a.depthMask(!0),a.activeTexture(a.TEXTURE0+5),a.bindTexture(a.TEXTURE_2D,null),a.activeTexture(a.TEXTURE0)),l&&a.enable(a.CULL_FACE),m||a.disable(a.DEPTH_TEST),v}function he(e,o,t,r,n,i){var u=n[0],a=n[1],s=n[2],v=n[3];ue(o,e.water);var c=ve(e,o&&o.meshObjects||[]),l=me(e,o,t||e.lastHelpers,e.track);t&&(e.lastHelpers=t),k(e.currentVP,u,a),k(e.previousVP,s,v),e.jitterPx=[(s[8]-u[8])/u[11]*i[0]/2,(s[9]-u[9])/u[11]*i[1]/2];var m=typeof window<"u"&&window.__gosx_scene3d_webgl_taa_readback===!0,_=(c.length||l.length||m)&&t?Te(e,c,t,i[0],i[1],l,r):0;e.active=_>0;var f=e.gl;Q().enabled()&&f.canvas&&f.canvas.parentNode&&(f.canvas.parentNode.setAttribute("data-gosx-scene3d-render-taa-movers",String(_)),f.canvas.parentNode.setAttribute("data-gosx-scene3d-render-taa-instanced-velocity-draws",String(e.instancedVelocityDraws)),f.canvas.parentNode.setAttribute("data-gosx-scene3d-render-taa-untracked-movers",String(e.untracked)))}function ye(e,o){var t=e.gl;t.activeTexture(t.TEXTURE0+4),t.bindTexture(t.TEXTURE_2D,e.active&&e.target?e.target.texture:null),t.uniform1i(D(t,o,"u_velocity"),4),t.uniform4f(D(t,o,"u_motion"),e.active?1:0,0,0,0),t.uniform4fv(D(t,o,"u_ocean"),e.ocean),t.uniform4fv(D(t,o,"u_pools[0]"),e.pools)}const be=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);function Re(e){var o=new Float32Array(20),t={gl:e,records:new Map,instanced:new Map,maskDrawn:!1,track:!1,untracked:0,instancedVelocityDraws:0,instancedMaskDraws:0,lastHelpers:null,programs:{},target:null,vao:null,width:0,height:0,frame:0,active:!1,current:new Float32Array(16),previous:new Float32Array(16),currentVP:new Float32Array(16),previousVP:new Float32Array(16),water:o,ocean:o.subarray(0,4),pools:o.subarray(4,20)};return{begin:function(r){t.active=!1,t.track=r===!0},update:function(r,n,i,u,a){he(t,r,n,i,u,a)},stats:function(){return{taaInstancedVelocityDraws:t.instancedVelocityDraws,taaInstancedMaskDraws:t.instancedMaskDraws,taaUntrackedMovers:t.untracked}},bindResolve:function(r){ye(t,r)},reset:function(){t.records.clear(),t.instanced.clear(),t.active=!1},dispose:function(){re(t),t.records.clear(),t.vao&&e.deleteVertexArray(t.vao),t.vao=null,t.programs={}}}}function ae(e,o){for(var t=0,r=1;e>0;)r/=o,t+=r*(e%o),e=Math.floor(e/o);return t}function we(e,o,t,r,n){var i=(ae(r%8+1,2)-.5)*2/o,u=(ae(r%8+1,3)-.5)*2/t;n[0]=i*.5,n[1]=u*.5;for(var a=0;a<4;a++)e[a*4]+=i*e[a*4+3],e[a*4+1]+=u*e[a*4+3]}function De(e,o){var t=null,r=null,n=!1,i=0,u=!1,a=0,s=0,v="",c=0,l=new Float32Array(16),m=new Float32Array(16),_=new Float32Array(16),f=null,p=new Float32Array(4),E=Re(e),y=null,x=null;function h(){t&&(j(e,t[0]),j(e,t[1])),t=null,u=!1,i=0,E.reset()}function U(R,b,T,w,N,X){var g=R.find(I=>I.kind==="taa"),O=g?R.slice(0,R.indexOf(g)+1):[];if(!g||!N||n||O.some(I=>I.kind===oe))return h(),!1;if(!e.getExtension("EXT_color_buffer_float")||!e.blitFramebuffer||!e.checkFramebufferStatus)return!1;if(r||(r=P(e,ne())),!r)return n=!0,!1;if(!t||a!==b.width||s!==b.height){h(),a=b.width,s=b.height,t=[W(e,a,s,!0),W(e,a,s,!0)];for(var L=0;L<2;L++)if(e.bindFramebuffer(e.FRAMEBUFFER,t[L].fbo),e.checkFramebufferStatus(e.FRAMEBUFFER)!==e.FRAMEBUFFER_COMPLETE)return h(),n=!0,!1}var F=JSON.stringify([O,O.some(I=>I.kind==="contactShadows")?X:null]),V=performance.now();f=K(w);var z=Math.hypot(f[12]-_[12],f[13]-_[13],f[14]-_[14])>2,C=f[8]*_[8]+f[9]*_[9]+f[10]*_[10]<.5,B=Math.abs(T[0]-m[0])>1e-4||Math.abs(T[5]-m[5])>1e-4||T[10]!==m[10]||T[11]!==m[11];return(v!==F||V-c>250||z||C||B)&&(u=!1),v=F,c=V,p[0]=0,p[1]=0,u&&we(T,a,s,i,p),y=T,x=w,E.begin(g.trackInstances===!0),u}function M(R,b,T){E.update(R,u?b:null,T&&T.depthTex||null,[y,x,m,l],[a,s])}function J(R,b,T,w){if(!t||!r||!w)return R;for(var N=t[i%2],X=t[(i+1)%2],g=0;g<5;g++)e.activeTexture(e.TEXTURE0+g),e.bindTexture(e.TEXTURE_2D,null);e.bindFramebuffer(e.FRAMEBUFFER,N.fbo),e.viewport(0,0,a,s),e.useProgram(r.program);for(var O=[R,b.depthTex,X.colorTex,X.depthTex],L=["u_texture","u_depthTexture","u_history","u_historyDepth"],F=0;F<4;F++)e.activeTexture(e.TEXTURE0+F),e.bindTexture(e.TEXTURE_2D,O[F]),e.uniform1i(D(e,r.program,L[F]),F);for(var V=[w.projection,f,l,m],z=["u_projection","u_inverseView","u_previousView","u_previousProjection"],C=0;C<4;C++)e.uniformMatrix4fv(D(e,r.program,z[C]),!1,V[C]);e.uniform4f(D(e,r.program,"u_temporalParams"),Math.max(0,Math.min(.95,d(T.historyWeight,.9))),Math.max(.5,Math.min(3,d(T.clampGamma,1))),Math.max(1e-4,Math.min(.1,d(T.depthThreshold,.01))),u?1:0),e.uniform4f(D(e,r.program,"u_temporalJitter"),p[0],p[1],p[2],p[3]),E.bindResolve(r.program),S(e,o.vao);for(var B=0;B<5;B++)e.activeTexture(e.TEXTURE0+B),e.bindTexture(e.TEXTURE_2D,null);return e.bindFramebuffer(e.READ_FRAMEBUFFER,b.fbo),e.bindFramebuffer(e.DRAW_FRAMEBUFFER,N.fbo),e.blitFramebuffer(0,0,a,s,0,0,a,s,e.DEPTH_BUFFER_BIT,e.NEAREST),l.set(w.view),m.set(w.projection),_.set(f),p[2]=p[0],p[3]=p[1],u=!0,i++,N.colorTex}return{prepare:U,motion:M,resolve:J,reset:h,ready:function(){return!!t&&!n},dispose:function(){h(),E.dispose(),r&&(e.deleteProgram(r.program),e.deleteShader(r.vertexShader),e.deleteShader(r.fragmentShader)),r=null},valid:function(){return u}}}const Fe=`#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform sampler2D u_depthTexture;
uniform float u_focusDistance;
uniform float u_aperture;
uniform float u_maxBlur;
uniform float u_near;
uniform float u_far;
out vec4 fragColor;
const float GOLDEN_ANGLE = 2.39996323;
const int DOF_TAPS = 48;
float linearDepth(float depth) {
    float z = depth * 2.0 - 1.0;
    return (2.0 * u_near * u_far) / max(0.0001, u_far + u_near - z * (u_far - u_near));
}
float cocOf(float depth, float maxBlur) { return clamp(abs(depth - u_focusDistance) * u_aperture * maxBlur, 0.0, maxBlur); }
void main() {
    vec2 texel = 1.0 / vec2(textureSize(u_texture, 0));
    float maxBlur = clamp(u_maxBlur, 0.0, 64.0);
    float centerDepth = linearDepth(texture(u_depthTexture, v_uv).r);
    float centerCoC = cocOf(centerDepth, maxBlur);
    vec3 color = texture(u_texture, v_uv).rgb;
    float total = 1.0;
    // Squared radius grows by 2 * stride per tap, so DOF_TAPS taps reach maxBlur.
    float stride = maxBlur * maxBlur / float(2 * DOF_TAPS);
    float radius = stride, angle = 0.0;
    for (int i = 0; i < DOF_TAPS; i++) {
        if (radius >= maxBlur || maxBlur < 0.5) break;
        vec2 uv = v_uv + vec2(cos(angle), sin(angle)) * texel * radius;
        vec3 sampleColor = texture(u_texture, uv).rgb;
        float sampleDepth = linearDepth(texture(u_depthTexture, uv).r);
        float sampleCoC = cocOf(sampleDepth, maxBlur);
        if (sampleDepth > centerDepth) sampleCoC = min(sampleCoC, centerCoC * 2.0);
        color += mix(color / total, sampleColor, smoothstep(radius - 0.5, radius + 0.5, sampleCoC));
        total += 1.0;
        radius += stride / radius;
        angle += GOLDEN_ANGLE;
    }
    fragColor = vec4(color / total, 1.0);
}`,ge=`#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_scene;
out vec4 fragColor;
void main() {
    vec3 c = texture(u_scene, v_uv).rgb;
    fragColor = vec4(log2(max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0001)), 0.0, 0.0, 1.0);
}`,Ae=`#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_luminance;
uniform sampler2D u_previous;
uniform vec4 u_settings;
uniform vec4 u_rates;
uniform float u_level;
out vec4 fragColor;
void main() {
    float average = exp2(textureLod(u_luminance, vec2(0.5), u_level).r);
    float target = clamp(u_settings.z / max(average, 0.0001) * exp2(u_settings.w), u_settings.x, u_settings.y);
    float previous = texture(u_previous, vec2(0.5)).r;
    float current = (u_rates.w > 0.5 || !(previous > 0.0)) ? target : previous;
    float rate = target > current ? u_rates.x : u_rates.y;
    fragColor = vec4(current + (target - current) * (1.0 - exp(-max(u_rates.z, 0.0) * rate)), average, 0.0, 1.0);
}`,Me=`#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_exposure;
out vec4 fragColor;
void main() {
    fragColor = vec4(vec3(texture(u_exposure, vec2(0.5)).r), 1.0);
}`;function Ce(e){if(!e||typeof e!="object")return null;var o=function(i,u){var a=Number(i);return isFinite(a)&&a>0?a:u},t=o(e.minExposure,.1),r=o(e.maxExposure,8),n=Number(e.compensation);return{minExposure:Math.min(t,r),maxExposure:Math.max(t,r),key:o(e.key,.18),speedUp:o(e.speedUp,3),speedDown:o(e.speedDown,1),compensation:isFinite(n)?Math.max(-8,Math.min(8,n)):0}}function Pe(e){var o=null,t=!1,r=null,n=null,i=[],u=0,a=-1,s=null,v=!1;function c(f,p,E){var y=e.createTexture();e.bindTexture(e.TEXTURE_2D,y),e.texStorage2D(e.TEXTURE_2D,E,e.R16F,f,p),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,E>1?e.LINEAR_MIPMAP_LINEAR:e.NEAREST),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,e.NEAREST);var x=e.createFramebuffer();return e.bindFramebuffer(e.FRAMEBUFFER,x),e.framebufferTexture2D(e.FRAMEBUFFER,e.COLOR_ATTACHMENT0,e.TEXTURE_2D,y,0),{texture:y,fbo:x}}function l(){return o||t?!!o:!e.getExtension("EXT_color_buffer_float")||typeof e.texStorage2D!="function"?(t=!0,!1):(o={luminance:P(e,ge),adapt:P(e,Ae),apply:P(e,Me)},!o.luminance||!o.adapt||!o.apply?(o=null,t=!0,!1):(r=Y(e),n=c(64,64,7),i=[c(1,1,1),c(1,1,1)],!0))}function m(){return A(e,o.luminance.program)&&A(e,o.adapt.program)&&A(e,o.apply.program)}function _(f,p,E,y){e.activeTexture(e.TEXTURE0+f),e.bindTexture(e.TEXTURE_2D,p),e.uniform1i(e.getUniformLocation(E,y),f)}return{apply:function(f,p,E,y,x){var h=Ce(y&&y.autoExposure);if(!h||!f||!f.framebuffer||!f.colorTexture||!l()||!m())return v=!1,!1;var U=typeof performance<"u"?performance.now():Date.now(),M=[d(x&&x.x,0),d(x&&x.y,0),d(x&&x.z,0)],J=!v||!s||Math.hypot(M[0]-s[0],M[1]-s[1],M[2]-s[2])>2,R=a<0||U-a>250?0:(U-a)/1e3;s=M,a=U,v=!0,e.disable(e.BLEND),e.disable(e.DEPTH_TEST),e.bindFramebuffer(e.FRAMEBUFFER,n.fbo),e.viewport(0,0,64,64),e.useProgram(o.luminance.program),_(0,f.colorTexture,o.luminance.program,"u_scene"),S(e,r.vao),e.bindTexture(e.TEXTURE_2D,n.texture),e.generateMipmap(e.TEXTURE_2D);var b=i[u%2],T=i[(u+1)%2];e.bindFramebuffer(e.FRAMEBUFFER,b.fbo),e.viewport(0,0,1,1),e.useProgram(o.adapt.program),_(0,n.texture,o.adapt.program,"u_luminance"),_(1,T.texture,o.adapt.program,"u_previous"),e.uniform4f(e.getUniformLocation(o.adapt.program,"u_settings"),h.minExposure,h.maxExposure,h.key,h.compensation),e.uniform4f(e.getUniformLocation(o.adapt.program,"u_rates"),h.speedUp,h.speedDown,R,J?1:0),e.uniform1f(e.getUniformLocation(o.adapt.program,"u_level"),6),S(e,r.vao),e.bindFramebuffer(e.FRAMEBUFFER,f.framebuffer),e.viewport(0,0,p,E);var w=typeof e.getParameter=="function"&&e.getParameter(e.DRAW_BUFFER1)===e.COLOR_ATTACHMENT1;return w&&e.drawBuffers([e.COLOR_ATTACHMENT0,e.NONE]),e.useProgram(o.apply.program),_(0,b.texture,o.apply.program,"u_exposure"),e.enable(e.BLEND),e.blendFuncSeparate(e.ZERO,e.SRC_COLOR,e.ZERO,e.ONE),S(e,r.vao),e.disable(e.BLEND),w&&e.drawBuffers([e.COLOR_ATTACHMENT0,e.COLOR_ATTACHMENT1]),e.activeTexture(e.TEXTURE0),u+=1,!0},dispose:function(){for(var f of[n].concat(i))f&&(e.deleteTexture(f.texture),e.deleteFramebuffer(f.fbo));if(o)for(var p in o)e.deleteProgram(o[p].program);r&&(e.deleteVertexArray(r.vao),r.vbo&&e.deleteBuffer(r.vbo)),o=null,n=null,i=[],r=null,t=!1,v=!1}}}window.__gosx_scene3d_postfx_webgl_api={temporal:function(e,o,t){return $(t),De(e,o)},autoExposure:function(e,o){return $(o),Pe(e)},dofSource:Fe}})();
