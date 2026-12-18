// Depth-backed post effects. Only the WebGL2 backend loads this module.
// View reconstruction supports the engine's perspective and orthographic cameras.
const SCENE_POST_VIEW_POSITION_GLSL = `
uniform sampler2D u_depthTexture;
uniform mat4 u_projection;
vec3 postViewPosition(vec2 uv, float depth) {
    vec3 ndc = vec3(uv * 2.0 - 1.0, depth * 2.0 - 1.0);
    float z = (u_projection[3][2] - ndc.z * u_projection[3][3]) /
              (ndc.z * u_projection[2][3] - u_projection[2][2]);
    float w = u_projection[2][3] * z + u_projection[3][3];
    return vec3((ndc.xy * w - u_projection[2].xy * z - u_projection[3].xy) /
                vec2(u_projection[0][0], u_projection[1][1]), z);
}
vec3 postViewNormal(vec2 uv, vec3 p) {
    vec2 t = 1.0 / vec2(textureSize(u_depthTexture, 0));
    vec3 l = postViewPosition(uv - vec2(t.x, 0), texture(u_depthTexture, uv - vec2(t.x, 0)).r);
    vec3 r = postViewPosition(uv + vec2(t.x, 0), texture(u_depthTexture, uv + vec2(t.x, 0)).r);
    vec3 b = postViewPosition(uv - vec2(0, t.y), texture(u_depthTexture, uv - vec2(0, t.y)).r);
    vec3 a = postViewPosition(uv + vec2(0, t.y), texture(u_depthTexture, uv + vec2(0, t.y)).r);
    vec3 dx = abs(r.z - p.z) < abs(p.z - l.z) ? r - p : p - l;
    vec3 dy = abs(a.z - p.z) < abs(p.z - b.z) ? a - p : p - b;
    vec3 n = cross(dx, dy);
    n /= max(length(n), 0.000001);
    vec3 viewRay = u_projection[2][3] == 0.0 ? vec3(0, 0, -1) : p;
    return dot(n, viewRay) > 0.0 ? -n : n;
}`;

const SCENE_POST_SSAO_SOURCE = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform float u_radius;
uniform float u_intensity;
uniform float u_bias;
out vec4 fragColor;
${SCENE_POST_VIEW_POSITION_GLSL}
void main() {
    vec4 color = texture(u_texture, v_uv);
    float depth = texture(u_depthTexture, v_uv).r;
    if (depth >= 0.999999) { fragColor = color; return; }
    vec3 p = postViewPosition(v_uv, depth);
    vec3 n = postViewNormal(v_uv, p);
    vec2 texel = 1.0 / vec2(textureSize(u_depthTexture, 0));
    float radius = clamp(u_radius, 1.0, 64.0);
    float viewRadius = abs((u_projection[2][3] * p.z + u_projection[3][3]) *
                           texel.y * radius * 2.0 / u_projection[1][1]);
    float occlusion = 0.0;
    for (int i = 0; i < 12; i++) {
        float angle = float(i) * 2.39996323;
        vec2 uv = v_uv + vec2(cos(angle), sin(angle)) * texel * radius * sqrt((float(i) + 0.5) / 12.0);
        if (any(lessThan(uv, vec2(0))) || any(greaterThan(uv, vec2(1)))) continue;
        float d = texture(u_depthTexture, uv).r;
        if (d >= 0.999999) continue;
        vec3 delta = postViewPosition(uv, d) - p;
        float distance = length(delta);
        float horizon = max(0.0, dot(n, delta) - u_bias) / max(distance, 0.000001);
        float range = 1.0 - smoothstep(viewRadius, viewRadius * 3.0, distance);
        occlusion += horizon * range;
    }
    float visibility = clamp(1.0 - occlusion * clamp(u_intensity, 0.0, 2.0) / 6.0, 0.0, 1.0);
    fragColor = vec4(color.rgb * visibility, color.a);
}`;

// A sampled depth attachment must never belong to the active draw framebuffer.
function sceneWebGLPostReadsDepth(kind: string) {
    return kind === "contactShadows" || kind === SCENE_POST_SSAO || kind === "gtao" || kind === "ssr" || kind === SCENE_POST_DOF || kind === SCENE_POST_CUSTOM_POST || kind === "atmosphere" || kind === "decals" || kind === "motionBlur";
}

// Multi-cascade / multi-light shadow atlas parity helper for WebGL2.
const SCENE_WEBGL_SHADOW_ATLAS_GLSL = `
uniform highp sampler2D u_shadowAtlas;
float sceneShadowAtlasSampleTile(mat4 lightMat, vec4 uvRect, float bias, float softness, vec3 worldPos) {
    vec4 p = lightMat * vec4(worldPos, 1.0);
    if (p.w <= 0.0) return 1.0;
    vec3 ndc = p.xyz / p.w;
    vec2 localUV = ndc.xy * 0.5 + 0.5;
    float receiver = ndc.z * 0.5 + 0.5;
    if (any(lessThan(localUV, vec2(0.0))) || any(greaterThan(localUV, vec2(1.0))) || receiver < 0.0 || receiver > 1.0) return 1.0;
    vec2 atlasSize = vec2(textureSize(u_shadowAtlas, 0));
    vec2 atlasTexel = 1.0 / max(atlasSize, vec2(1.0));
    vec2 uvMin = uvRect.xy + atlasTexel * 0.5;
    vec2 uvMax = uvRect.xy + uvRect.zw - atlasTexel * 0.5;
    vec2 baseUV = uvRect.xy + localUV * uvRect.zw;
    float r = clamp(receiver - bias, 0.0, 1.0);
    float rad = max(1.0, 1.0 + softness * 3.0);
    vec2 taps[4] = vec2[4](vec2(0.85, 0.35), vec2(-0.85, -0.35), vec2(-0.35, 0.85), vec2(0.35, -0.85));
    float lit = 0.0;
    for (int i = 0; i < 4; i++) {
        vec2 suv = clamp(baseUV + taps[i] * atlasTexel * rad, uvMin, uvMax);
        float d = texture(u_shadowAtlas, suv).r;
        lit += (r > d) ? 0.0 : 1.0;
    }
    return lit * 0.25;
}`;
function sceneWebGLPlanShadowAtlas(lights: any[], atlasSize: number = 2048, maxPixels: any = 0, opts: any = null) {
    if (maxPixels && typeof maxPixels === "object") { opts = maxPixels; maxPixels = 0; }
    const size = Math.max(256, Math.min(4096, Math.floor(sceneNumber(atlasSize, 2048))));
    const lightArray = Array.isArray(lights) ? lights : [];
    const requests: any[] = [];
    for (let i = 0; i < lightArray.length; i++) {
        const l = lightArray[i];
        if (!l || !l.castShadow) continue;
        const kind = typeof l.kind === "string" ? l.kind.toLowerCase() : "";
        if (kind !== "directional" && kind !== "spot" && kind !== "point") continue;
        const cascades = kind === "directional" ? Math.max(1, Math.min(4, Math.floor(sceneNumber(l.shadowCascades, 1)))) : (kind === "point" ? 6 : 1);
        const tileSize = Math.max(128, Math.min(1024, Math.floor(sceneNumber(l.shadowSize, kind === "directional" ? 1024 : 512))));
        requests.push({ light: l, lightIndex: i, kind: kind, cascades: cascades, tileSize: tileSize, priority: kind === "directional" ? 1e6 : Math.max(0.1, sceneNumber(l.intensity, 1)) });
    }
    requests.sort(function(a: any, b: any) { return b.priority - a.priority || a.lightIndex - b.lightIndex; });
    const budget = Math.floor((maxPixels > 0 ? Math.min(maxPixels, size * size) : size * size) * Math.pow(Math.max(0, Math.min(1, sceneNumber(opts && opts.auxiliaryScale, 1))), 2));
    let totalArea = 0;
    for (let i = 0; i < requests.length; i++) totalArea += requests[i].cascades * requests[i].tileSize * requests[i].tileSize;
    while (totalArea > budget) {
        let shrunk = false;
        for (let i = requests.length - 1; i >= 0 && totalArea > budget; i--) {
            if (requests[i].tileSize > 128) {
                const prev = requests[i].cascades * requests[i].tileSize * requests[i].tileSize;
                requests[i].tileSize = Math.max(128, Math.floor(requests[i].tileSize / 2));
                totalArea -= prev - requests[i].cascades * requests[i].tileSize * requests[i].tileSize;
                shrunk = true;
            }
        }
        if (!shrunk) break;
    }
    // Simple deterministic shelf packer for WebGL2 shadow tiles.
    let cursorX = 0, cursorY = 0, shelfH = 0;
    const invSize = 1 / size;
    const tiles: any[] = [];
    for (let i = 0; i < requests.length; i++) {
        const req = requests[i];
        const ts = req.tileSize;
        for (let c = 0; c < req.cascades; c++) {
            if (cursorX + ts > size) {
                cursorX = 0;
                cursorY += shelfH;
                shelfH = 0;
            }
            if (cursorY + ts > size) break;
            tiles.push({
                lightIndex: req.lightIndex,
                kind: req.kind,
                layerIndex: c,
                x: cursorX,
                y: cursorY,
                size: ts,
                uvRect: [cursorX * invSize, cursorY * invSize, ts * invSize, ts * invSize],
                bias: sceneNumber(req.light.shadowBias, 0.005),
                softness: Math.max(0, sceneNumber(req.light.shadowSoftness, 0)),
            });
            cursorX += ts;
            if (ts > shelfH) shelfH = ts;
        }
    }
    return { atlasSize: size, tiles: tiles };
}

function createSceneWebGLShadowAtlasHelper(gl: any, atlasSize: number = 2048) {
    let fbo: any = null, depthTex: any = null, curSize = 0;
    function ensure(size: number) {
        const want = Math.max(256, Math.min(4096, Math.floor(sceneNumber(size, atlasSize))));
        if (fbo && depthTex && curSize === want) return { framebuffer: fbo, depthTexture: depthTex, size: curSize };
        dispose();
        fbo = gl.createFramebuffer();
        depthTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, depthTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, want, want, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depthTex, 0);
        gl.drawBuffers([gl.NONE]);
        gl.readBuffer(gl.NONE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        curSize = want;
        return { framebuffer: fbo, depthTexture: depthTex, size: curSize };
    }
    function beginAtlas(size: number) {
        const target = ensure(size);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        gl.enable(gl.SCISSOR_TEST);
        gl.viewport(0, 0, target.size, target.size);
        gl.scissor(0, 0, target.size, target.size);
        gl.clearDepth(1.0);
        gl.clear(gl.DEPTH_BUFFER_BIT);
        return target;
    }
    function beginTile(tile: any) {
        if (!tile) return;
        gl.viewport(tile.x, tile.y, tile.size, tile.size);
        gl.scissor(tile.x, tile.y, tile.size, tile.size);
    }
    function endAtlas() {
        gl.disable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    function dispose() {
        if (fbo) { gl.deleteFramebuffer(fbo); fbo = null; }
        if (depthTex) { gl.deleteTexture(depthTex); depthTex = null; }
        curSize = 0;
    }
    return { ensure: ensure, beginAtlas: beginAtlas, beginTile: beginTile, endAtlas: endAtlas, dispose: dispose };
}
