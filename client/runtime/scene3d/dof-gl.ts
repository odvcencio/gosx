// WebGL2 depth of field: golden-angle CoC gather with polygonal aperture bokeh and highlight-preserving normalized accumulation.
// Foreground taps may bleed over sharp pixels; background taps cannot pull across a sharp subject.
const SCENE_POST_DOF_SOURCE = `#version 300 es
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
const float GOLDEN_ANGLE = 2.39996323; const int DOF_TAPS = 48; const float BLADES = 6.0;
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
    // Squared radius grows by 2 * stride per tap, so DOF_TAPS taps reach maxBlur.
    float stride = maxBlur * maxBlur / float(2 * DOF_TAPS), baseRadius = stride, angle = 0.0; float n = clamp(BLADES, 3.0, 12.0);
    for (int i = 0; i < DOF_TAPS; i++) {
        if (baseRadius >= maxBlur || maxBlur < 0.5) break;
        float sector = 6.2831853 / n, sectorAngle = mod(angle + 3.14159265 / n, sector) - 3.14159265 / n;
        float rScale = BLADES >= 3.0 ? cos(3.14159265 / n) / cos(sectorAngle) : 1.0, radius = baseRadius * rScale;
        vec2 edge = abs(v_uv * 2.0 - 1.0); float edgeFactor = 1.0 - 0.35 * max(edge.x, edge.y); vec2 uv = v_uv + vec2(cos(angle), sin(angle)) * texel * radius * edgeFactor;
        vec3 rawSample = texture(u_texture, uv).rgb;
        vec3 sampleColor = clamp(mix(rawSample, vec3(0.0), isnan(rawSample)), vec3(0.0), vec3(64.0));
        float sampleDepth = linearDepth(texture(u_depthTexture, uv).r);
        float sampleCoC = cocOf(sampleDepth, maxBlur);
        if (sampleDepth > centerDepth) sampleCoC = min(sampleCoC, centerCoC * 2.0);
        float bokW = 1.0 + max(dot(sampleColor, vec3(0.2126, 0.7152, 0.0722)) - 1.0, 0.0) * 1.5;
        float contribution = smoothstep(radius - 0.5, radius + 0.5, sampleCoC) * bokW; colorSum += sampleColor * contribution; total += contribution;
        baseRadius += stride / baseRadius; angle += GOLDEN_ANGLE;
    }
    fragColor = vec4(colorSum / total, centerSample.a);
}`;
