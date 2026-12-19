// WebGL2 depth of field: golden-angle CoC gather with polygonal aperture bokeh and highlight-preserving normalized accumulation.
// Foreground taps may bleed over sharp pixels; background taps cannot pull across a sharp subject.
const SCENE_POST_DOF_SOURCE = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture, u_depthTexture;
uniform float u_focusDistance, u_aperture, u_maxBlur;
uniform float u_near, u_far;
out vec4 fragColor;
const float GOLDEN_ANGLE = 2.39996323; const int DOF_TAPS = 48; uniform float u_blades;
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
    vec4 centerSample = texture(u_texture, v_uv);
    vec3 rawCenter = centerSample.rgb;
    vec3 color = clamp(mix(rawCenter, vec3(0.0), isnan(rawCenter)), vec3(0.0), vec3(64.0));
    if (maxBlur < 0.5) { fragColor = vec4(color, centerSample.a); return; }
    float total = 1.0 + max(dot(color, vec3(0.2126, 0.7152, 0.0722)) - 1.0, 0.0) * 1.5; vec3 colorSum = color * total;
    // Equal-area rings keep all 48 taps in the aperture even at 64 px.
    float n = clamp(u_blades, 3.0, 12.0), sector = 6.2831853 / n;
    float inradius = cos(3.14159265 / n);
    float edge = clamp(1.0 - dot(v_uv - vec2(0.5), v_uv - vec2(0.5)) * 1.6, 0.45, 1.0);
    vec2 dir = vec2(1.0, 0.0);
    const mat2 turn = mat2(cos(GOLDEN_ANGLE), sin(GOLDEN_ANGLE), -sin(GOLDEN_ANGLE), cos(GOLDEN_ANGLE));
    for (int i = 0; i < DOF_TAPS; i++) {
        float baseRadius = maxBlur * sqrt((float(i) + 0.5) / float(DOF_TAPS));
        float angle = float(i) * GOLDEN_ANGLE;
        float sectorAngle = angle - floor(angle / sector + 0.5) * sector;
        float radius = u_blades >= 3.0 ? baseRadius * inradius / cos(sectorAngle) : baseRadius;
        vec2 uv = v_uv + dir * texel * radius;
        dir = turn * dir;
        vec3 rawSample = texture(u_texture, uv).rgb;
        vec3 sampleColor = clamp(mix(rawSample, vec3(0.0), isnan(rawSample)), vec3(0.0), vec3(64.0));
        float sampleDepth = linearDepth(texture(u_depthTexture, uv).r);
        float sampleCoC = cocOf(sampleDepth, maxBlur);
        if (sampleDepth > centerDepth) sampleCoC = min(sampleCoC, centerCoC * 2.0);
        float bokW = 1.0 + max(dot(sampleColor, vec3(0.2126, 0.7152, 0.0722)) - 1.0, 0.0) * 1.5;
        float catEye = mix(1.0, edge, clamp(radius / maxBlur, 0.0, 1.0));
        float depthReject = sampleDepth < centerDepth && centerCoC < sampleCoC
            ? clamp((centerDepth - sampleDepth) / max(centerDepth * 0.02, 0.001), 0.0, 1.0) : 1.0;
        float contribution = smoothstep(radius - 0.5, radius + 0.5, sampleCoC) * bokW * catEye * depthReject;
        colorSum += sampleColor * contribution;
        total += contribution;
    }
    fragColor = vec4(colorSum / total, centerSample.a);
}`;
