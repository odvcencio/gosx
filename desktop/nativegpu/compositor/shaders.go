package compositor

// sdfWGSL renders instanced SDF rounded rectangles (solid, CSS linear gradient,
// border), outer and inset soft rounded box shadows, and anti-aliased capsule
// lines with optional rounded clip masking and CSS filter effects. Each
// instance expands to a 6-vertex quad via vertex_index.
const sdfWGSL = `
struct Viewport {
    size: vec2<f32>,
    pad: vec2<f32>,
}

@group(0) @binding(0)
var<uniform> vp: Viewport;

struct VSIn {
    @location(0) quad: vec4<f32>,
    @location(1) geom: vec4<f32>,
    @location(2) radii: vec4<f32>,
    @location(3) fill_from: vec4<f32>,
    @location(4) fill_to: vec4<f32>,
    @location(5) border_color: vec4<f32>,
    @location(6) params: vec4<f32>,
    @location(7) clip_rect: vec4<f32>,
    @location(8) clip_radii: vec4<f32>,
    @location(9) filter_params: vec4<f32>,
}

struct VSOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) px_pos: vec2<f32>,
    @location(1) geom: vec4<f32>,
    @location(2) radii: vec4<f32>,
    @location(3) fill_from: vec4<f32>,
    @location(4) fill_to: vec4<f32>,
    @location(5) border_color: vec4<f32>,
    @location(6) params: vec4<f32>,
    @location(7) clip_rect: vec4<f32>,
    @location(8) clip_radii: vec4<f32>,
    @location(9) filter_params: vec4<f32>,
}

fn quad_corner(vid: u32) -> vec2<f32> {
    switch (vid) {
        case 0u: { return vec2<f32>(0.0, 0.0); }
        case 1u: { return vec2<f32>(0.0, 1.0); }
        case 2u: { return vec2<f32>(1.0, 1.0); }
        case 3u: { return vec2<f32>(0.0, 0.0); }
        case 4u: { return vec2<f32>(1.0, 1.0); }
        default: { return vec2<f32>(1.0, 0.0); }
    }
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, in: VSIn) -> VSOut {
    var out: VSOut;
    let c = quad_corner(vid);
    let pos = mix(in.quad.xy, in.quad.zw, c);
    let ndc_x = (pos.x / vp.size.x) * 2.0 - 1.0;
    let ndc_y = 1.0 - (pos.y / vp.size.y) * 2.0;
    out.clip_pos = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
    out.px_pos = pos;
    out.geom = in.geom;
    out.radii = in.radii;
    out.fill_from = in.fill_from;
    out.fill_to = in.fill_to;
    out.border_color = in.border_color;
    out.params = in.params;
    out.clip_rect = in.clip_rect;
    out.clip_radii = in.clip_radii;
    out.filter_params = in.filter_params;
    return out;
}

fn rounded_box_sdf(p: vec2<f32>, half_size: vec2<f32>, r: vec4<f32>) -> f32 {
    var cr = r.x;
    if (p.x >= 0.0) {
        if (p.y < 0.0) {
            cr = r.y;
        } else {
            cr = r.z;
        }
    } else {
        if (p.y < 0.0) {
            cr = r.x;
        } else {
            cr = r.w;
        }
    }
    let q = abs(p) - half_size + vec2<f32>(cr, cr);
    return length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - cr;
}

fn segment_sdf(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
    let pa = p - a;
    let ba = b - a;
    let denom = max(dot(ba, ba), 1e-6);
    let h = clamp(dot(pa, ba) / denom, 0.0, 1.0);
    return length(pa - ba * h);
}

fn clip_mask(p: vec2<f32>, clip_rect: vec4<f32>, clip_radii: vec4<f32>) -> f32 {
    if (clip_rect.z <= 0.0 || clip_rect.w <= 0.0) {
        return 1.0;
    }
    let cd = rounded_box_sdf(p - clip_rect.xy, clip_rect.zw, clip_radii);
    return clamp(0.5 - cd, 0.0, 1.0);
}

fn erf_approx(x: f32) -> f32 {
    let s = sign(x);
    let a = abs(x);
    let t = 1.0 / (1.0 + 0.3275911 * a);
    let y = 1.0 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * exp(-a * a);
    return s * y;
}

fn soft_coverage(d: f32, blur: f32) -> f32 {
    if (blur <= 0.5) {
        return clamp(0.5 - d, 0.0, 1.0);
    }
    let sigma = max(blur * 0.5, 0.5);
    return 0.5 * (1.0 - erf_approx(d / (sigma * 1.41421356)));
}

fn apply_color_filter(rgb: vec3<f32>, filt: vec4<f32>) -> vec3<f32> {
    var col = rgb;
    if (filt.y != 0.0) {
        col = clamp(col * max(filt.y, 0.0), vec3<f32>(0.0), vec3<f32>(1.0));
    }
    let g = clamp(filt.z, 0.0, 1.0);
    if (g > 0.0) {
        let lum = dot(col, vec3<f32>(0.2126, 0.7152, 0.0722));
        col = mix(col, vec3<f32>(lum), g);
    }
    return col;
}

@fragment
fn fs_main(in: VSOut) -> @location(0) vec4<f32> {
    let cm = clip_mask(in.px_pos, in.clip_rect, in.clip_radii);
    if (cm <= 0.001) {
        discard;
    }

    let kind = in.params.x;
    let fblur = max(in.filter_params.x, 0.0);

    // Kind 3: inset rounded box shadow
    // geom = outer (cx, cy, hw, hh), radii = outer radii
    // fill_to = inner cutout (cx, cy, hw, hh), border_color = inner cutout radii
    // params.y = blur, params.z = inner_empty flag (>0.5 => full interior shadowed)
    if (kind > 2.5) {
        let outer_d = rounded_box_sdf(in.px_pos - in.geom.xy, in.geom.zw, in.radii);
        let outer_cov = clamp(0.5 - outer_d, 0.0, 1.0);
        if (outer_cov <= 0.001) {
            discard;
        }
        let blur = max(in.params.y, 0.0) + fblur;
        var shadow_cov = outer_cov;
        if (in.params.z < 0.5) {
            let inner_d = rounded_box_sdf(in.px_pos - in.fill_to.xy, in.fill_to.zw, in.border_color);
            let cutout_cov = soft_coverage(inner_d, blur);
            shadow_cov = clamp(1.0 - cutout_cov, 0.0, 1.0) * outer_cov;
        }
        let cov = shadow_cov * cm;
        if (cov <= 0.001) {
            discard;
        }
        let rgb = apply_color_filter(in.fill_from.rgb, in.filter_params);
        return vec4<f32>(rgb, in.fill_from.a * cov);
    }

    // Kind 2: anti-aliased line segment
    if (kind > 1.5) {
        let a = in.geom.xy;
        let b = in.geom.zw;
        let half_w = in.params.y * 0.5;
        let d = segment_sdf(in.px_pos, a, b) - half_w;
        let cov = soft_coverage(d, fblur) * cm;
        if (cov <= 0.001) {
            discard;
        }
        let rgb = apply_color_filter(in.fill_from.rgb, in.filter_params);
        return vec4<f32>(rgb, in.fill_from.a * cov);
    }

    let center = in.geom.xy;
    let half_size = in.geom.zw;
    let local = in.px_pos - center;
    let d = rounded_box_sdf(local, half_size, in.radii);

    // Kind 1: soft rounded outer box shadow
    if (kind > 0.5) {
        let blur = max(in.params.y, 0.0) + fblur;
        let cov = soft_coverage(d, blur) * cm;
        if (cov <= 0.001) {
            discard;
        }
        let rgb = apply_color_filter(in.fill_from.rgb, in.filter_params);
        return vec4<f32>(rgb, in.fill_from.a * cov);
    }

    // Kind 0: rounded rectangle (solid or linear gradient + optional border)
    let outer_cov = soft_coverage(d, fblur);
    if (outer_cov <= 0.001) {
        discard;
    }

    var fill = in.fill_from;
    if (in.params.z > 0.5) {
        let ang = in.params.w;
        // CSS angle: 0 = bottom-to-top, 90 = left-to-right, 180 = top-to-bottom.
        let dir = vec2<f32>(sin(ang), -cos(ang));
        let proj_half = abs(dir.x) * half_size.x + abs(dir.y) * half_size.y;
        let denom = max(proj_half * 2.0, 1e-5);
        let t = clamp((dot(local, dir) + proj_half) / denom, 0.0, 1.0);
        fill = mix(in.fill_from, in.fill_to, t);
    }

    let border_w = max(in.params.y, 0.0);
    var out_col = fill;
    if (border_w > 0.0 && in.border_color.a > 0.0) {
        let inner_cov = clamp(0.5 - (d + border_w), 0.0, 1.0);
        let border_mix = clamp(1.0 - inner_cov, 0.0, 1.0);
        let bc = in.border_color;
        let fa = fill.a;
        let ba = bc.a * border_mix;
        let oa = ba + fa * (1.0 - ba);
        var rgb = fill.rgb;
        if (oa > 1e-5) {
            rgb = (bc.rgb * ba + fill.rgb * fa * (1.0 - ba)) / oa;
        }
        out_col = vec4<f32>(rgb, oa);
    }

    let final_a = out_col.a * outer_cov * cm;
    if (final_a <= 0.001) {
        discard;
    }
    let rgb = apply_color_filter(out_col.rgb, in.filter_params);
    return vec4<f32>(rgb, final_a);
}
`

// imageWGSL renders instanced alpha-blended RGBA textured quads with rounded
// corner and rounded clip SDF masking and CSS filter effects.
const imageWGSL = `
struct Viewport {
    size: vec2<f32>,
    pad: vec2<f32>,
}

@group(0) @binding(0)
var<uniform> vp: Viewport;

@group(1) @binding(0)
var img_tex: texture_2d<f32>;

@group(1) @binding(1)
var img_samp: sampler;

struct VSIn {
    @location(0) dst_rect: vec4<f32>,
    @location(1) rect: vec4<f32>,
    @location(2) radii: vec4<f32>,
    @location(3) clip_rect: vec4<f32>,
    @location(4) clip_radii: vec4<f32>,
    @location(5) opacity: f32,
    @location(6) filter_params: vec4<f32>,
}

struct VSOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) px_pos: vec2<f32>,
    @location(1) uv: vec2<f32>,
    @location(2) rect: vec4<f32>,
    @location(3) radii: vec4<f32>,
    @location(4) clip_rect: vec4<f32>,
    @location(5) clip_radii: vec4<f32>,
    @location(6) opacity: f32,
    @location(7) filter_params: vec4<f32>,
}

fn quad_corner(vid: u32) -> vec2<f32> {
    switch (vid) {
        case 0u: { return vec2<f32>(0.0, 0.0); }
        case 1u: { return vec2<f32>(0.0, 1.0); }
        case 2u: { return vec2<f32>(1.0, 1.0); }
        case 3u: { return vec2<f32>(0.0, 0.0); }
        case 4u: { return vec2<f32>(1.0, 1.0); }
        default: { return vec2<f32>(1.0, 0.0); }
    }
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, in: VSIn) -> VSOut {
    var out: VSOut;
    let c = quad_corner(vid);
    let pos = mix(in.dst_rect.xy, in.dst_rect.zw, c);
    let ndc_x = (pos.x / vp.size.x) * 2.0 - 1.0;
    let ndc_y = 1.0 - (pos.y / vp.size.y) * 2.0;
    out.clip_pos = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
    out.px_pos = pos;
    out.uv = c;
    out.rect = in.rect;
    out.radii = in.radii;
    out.clip_rect = in.clip_rect;
    out.clip_radii = in.clip_radii;
    out.opacity = in.opacity;
    out.filter_params = in.filter_params;
    return out;
}

fn rounded_box_sdf(p: vec2<f32>, half_size: vec2<f32>, r: vec4<f32>) -> f32 {
    var cr = r.x;
    if (p.x >= 0.0) {
        if (p.y < 0.0) {
            cr = r.y;
        } else {
            cr = r.z;
        }
    } else {
        if (p.y < 0.0) {
            cr = r.x;
        } else {
            cr = r.w;
        }
    }
    let q = abs(p) - half_size + vec2<f32>(cr, cr);
    return length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - cr;
}

fn apply_color_filter(rgb: vec3<f32>, filt: vec4<f32>) -> vec3<f32> {
    var col = rgb;
    if (filt.y != 0.0) {
        col = clamp(col * max(filt.y, 0.0), vec3<f32>(0.0), vec3<f32>(1.0));
    }
    let g = clamp(filt.z, 0.0, 1.0);
    if (g > 0.0) {
        let lum = dot(col, vec3<f32>(0.2126, 0.7152, 0.0722));
        col = mix(col, vec3<f32>(lum), g);
    }
    return col;
}

fn sample_image_filtered(uv: vec2<f32>, blur_px: f32) -> vec4<f32> {
    if (blur_px <= 0.5) {
        return textureSample(img_tex, img_samp, uv);
    }
    let dims = max(vec2<f32>(textureDimensions(img_tex)), vec2<f32>(1.0));
    let sigma = max(blur_px * 0.5, 0.5);
    let step_px = max(sigma * 0.75, 0.5);
    let step_uv = vec2<f32>(step_px) / dims;
    let inv2s2 = 1.0 / (2.0 * sigma * sigma);
    var acc_rgb = vec3<f32>(0.0);
    var acc_a = 0.0;
    var wsum = 0.0;
    for (var dy = -3; dy <= 3; dy = dy + 1) {
        for (var dx = -3; dx <= 3; dx = dx + 1) {
            let ox = f32(dx) * step_px;
            let oy = f32(dy) * step_px;
            let w = exp(-(ox * ox + oy * oy) * inv2s2);
            let s = textureSample(img_tex, img_samp, uv + vec2<f32>(f32(dx), f32(dy)) * step_uv);
            acc_rgb = acc_rgb + s.rgb * (s.a * w);
            acc_a = acc_a + s.a * w;
            wsum = wsum + w;
        }
    }
    let a = acc_a / max(wsum, 1e-5);
    var rgb = vec3<f32>(0.0);
    if (acc_a > 1e-5) {
        rgb = acc_rgb / acc_a;
    }
    return vec4<f32>(rgb, a);
}

@fragment
fn fs_main(in: VSOut) -> @location(0) vec4<f32> {
    var cm = 1.0;
    if (in.clip_rect.z > 0.0 && in.clip_rect.w > 0.0) {
        let cd = rounded_box_sdf(in.px_pos - in.clip_rect.xy, in.clip_rect.zw, in.clip_radii);
        cm = clamp(0.5 - cd, 0.0, 1.0);
    }
    let d = rounded_box_sdf(in.px_pos - in.rect.xy, in.rect.zw, in.radii);
    let mask = clamp(0.5 - d, 0.0, 1.0) * cm * in.opacity;
    if (mask <= 0.001) {
        discard;
    }
    let tex_col = sample_image_filtered(in.uv, max(in.filter_params.x, 0.0));
    let a = tex_col.a * mask;
    if (a <= 0.001) {
        discard;
    }
    let rgb = apply_color_filter(tex_col.rgb, in.filter_params);
    return vec4<f32>(rgb, a);
}
`

// textWGSL renders instanced R8Unorm coverage glyph quads from the
// textlayout-backed glyph atlas with optional rounded clip masking, synthetic
// italic shear, and CSS filter effects.
const textWGSL = `
struct Viewport {
    size: vec2<f32>,
    pad: vec2<f32>,
}

@group(0) @binding(0)
var<uniform> vp: Viewport;

@group(1) @binding(0)
var glyph_tex: texture_2d<f32>;

@group(1) @binding(1)
var glyph_samp: sampler;

struct VSIn {
    @location(0) dst_rect: vec4<f32>,
    @location(1) uv_rect: vec4<f32>,
    @location(2) color: vec4<f32>,
    @location(3) clip_rect: vec4<f32>,
    @location(4) clip_radii: vec4<f32>,
    @location(5) shear: f32,
    @location(6) filter_params: vec4<f32>,
}

struct VSOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) px_pos: vec2<f32>,
    @location(1) uv: vec2<f32>,
    @location(2) color: vec4<f32>,
    @location(3) clip_rect: vec4<f32>,
    @location(4) clip_radii: vec4<f32>,
    @location(5) filter_params: vec4<f32>,
}

fn quad_corner(vid: u32) -> vec2<f32> {
    switch (vid) {
        case 0u: { return vec2<f32>(0.0, 0.0); }
        case 1u: { return vec2<f32>(0.0, 1.0); }
        case 2u: { return vec2<f32>(1.0, 1.0); }
        case 3u: { return vec2<f32>(0.0, 0.0); }
        case 4u: { return vec2<f32>(1.0, 1.0); }
        default: { return vec2<f32>(1.0, 0.0); }
    }
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, in: VSIn) -> VSOut {
    var out: VSOut;
    let c = quad_corner(vid);
    var pos = mix(in.dst_rect.xy, in.dst_rect.zw, c);
    pos.x = pos.x + (1.0 - c.y) * in.shear;
    let ndc_x = (pos.x / vp.size.x) * 2.0 - 1.0;
    let ndc_y = 1.0 - (pos.y / vp.size.y) * 2.0;
    out.clip_pos = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
    out.px_pos = pos;
    out.uv = mix(in.uv_rect.xy, in.uv_rect.zw, c);
    out.color = in.color;
    out.clip_rect = in.clip_rect;
    out.clip_radii = in.clip_radii;
    out.filter_params = in.filter_params;
    return out;
}

fn rounded_box_sdf(p: vec2<f32>, half_size: vec2<f32>, r: vec4<f32>) -> f32 {
    var cr = r.x;
    if (p.x >= 0.0) {
        if (p.y < 0.0) {
            cr = r.y;
        } else {
            cr = r.z;
        }
    } else {
        if (p.y < 0.0) {
            cr = r.x;
        } else {
            cr = r.w;
        }
    }
    let q = abs(p) - half_size + vec2<f32>(cr, cr);
    return length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - cr;
}

fn apply_color_filter(rgb: vec3<f32>, filt: vec4<f32>) -> vec3<f32> {
    var col = rgb;
    if (filt.y != 0.0) {
        col = clamp(col * max(filt.y, 0.0), vec3<f32>(0.0), vec3<f32>(1.0));
    }
    let g = clamp(filt.z, 0.0, 1.0);
    if (g > 0.0) {
        let lum = dot(col, vec3<f32>(0.2126, 0.7152, 0.0722));
        col = mix(col, vec3<f32>(lum), g);
    }
    return col;
}

@fragment
fn fs_main(in: VSOut) -> @location(0) vec4<f32> {
    var cm = 1.0;
    if (in.clip_rect.z > 0.0 && in.clip_rect.w > 0.0) {
        let cd = rounded_box_sdf(in.px_pos - in.clip_rect.xy, in.clip_rect.zw, in.clip_radii);
        cm = clamp(0.5 - cd, 0.0, 1.0);
    }
    var cov = textureSample(glyph_tex, glyph_samp, in.uv).r;
    let blur_px = max(in.filter_params.x, 0.0);
    if (blur_px > 0.5) {
        let dims = max(vec2<f32>(textureDimensions(glyph_tex)), vec2<f32>(1.0));
        let sigma = max(blur_px * 0.5, 0.5);
        let step_px = max(sigma * 0.65, 0.5);
        let step_uv = vec2<f32>(step_px) / dims;
        let inv2s2 = 1.0 / (2.0 * sigma * sigma);
        var acc = 0.0;
        var wsum = 0.0;
        for (var dy = -2; dy <= 2; dy = dy + 1) {
            for (var dx = -2; dx <= 2; dx = dx + 1) {
                let ox = f32(dx) * step_px;
                let oy = f32(dy) * step_px;
                let w = exp(-(ox * ox + oy * oy) * inv2s2);
                acc = acc + textureSample(glyph_tex, glyph_samp, in.uv + vec2<f32>(f32(dx), f32(dy)) * step_uv).r * w;
                wsum = wsum + w;
            }
        }
        cov = acc / max(wsum, 1e-5);
    }
    let a = in.color.a * cov * cm;
    if (a <= 0.001) {
        discard;
    }
    let rgb = apply_color_filter(in.color.rgb, in.filter_params);
    return vec4<f32>(rgb, a);
}
`

// backdropWGSL implements a two-pass separable Gaussian blur over a snapshot
// texture of the already-composited framebuffer, clipping the final vertical
// pass to a rounded rectangle and the active rounded clip region.
const backdropWGSL = `
struct Viewport {
    size: vec2<f32>,
    pad: vec2<f32>,
}

@group(0) @binding(0)
var<uniform> vp: Viewport;

@group(1) @binding(0)
var src_tex: texture_2d<f32>;

@group(1) @binding(1)
var src_samp: sampler;

struct VSIn {
    @location(0) dst_rect: vec4<f32>,
    @location(1) rect: vec4<f32>,
    @location(2) radii: vec4<f32>,
    @location(3) clip_rect: vec4<f32>,
    @location(4) clip_radii: vec4<f32>,
    @location(5) params: vec4<f32>,
}

struct VSOut {
    @builtin(position) clip_pos: vec4<f32>,
    @location(0) px_pos: vec2<f32>,
    @location(1) rect: vec4<f32>,
    @location(2) radii: vec4<f32>,
    @location(3) clip_rect: vec4<f32>,
    @location(4) clip_radii: vec4<f32>,
    @location(5) params: vec4<f32>,
}

fn quad_corner(vid: u32) -> vec2<f32> {
    switch (vid) {
        case 0u: { return vec2<f32>(0.0, 0.0); }
        case 1u: { return vec2<f32>(0.0, 1.0); }
        case 2u: { return vec2<f32>(1.0, 1.0); }
        case 3u: { return vec2<f32>(0.0, 0.0); }
        case 4u: { return vec2<f32>(1.0, 1.0); }
        default: { return vec2<f32>(1.0, 0.0); }
    }
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32, in: VSIn) -> VSOut {
    var out: VSOut;
    let c = quad_corner(vid);
    let pos = mix(in.dst_rect.xy, in.dst_rect.zw, c);
    let ndc_x = (pos.x / vp.size.x) * 2.0 - 1.0;
    let ndc_y = 1.0 - (pos.y / vp.size.y) * 2.0;
    out.clip_pos = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
    out.px_pos = pos;
    out.rect = in.rect;
    out.radii = in.radii;
    out.clip_rect = in.clip_rect;
    out.clip_radii = in.clip_radii;
    out.params = in.params;
    return out;
}

fn rounded_box_sdf(p: vec2<f32>, half_size: vec2<f32>, r: vec4<f32>) -> f32 {
    var cr = r.x;
    if (p.x >= 0.0) {
        if (p.y < 0.0) {
            cr = r.y;
        } else {
            cr = r.z;
        }
    } else {
        if (p.y < 0.0) {
            cr = r.x;
        } else {
            cr = r.w;
        }
    }
    let q = abs(p) - half_size + vec2<f32>(cr, cr);
    return length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - cr;
}

fn blur_1d(px: vec2<f32>, dir: vec2<f32>, sigma: f32, radius: i32) -> vec4<f32> {
    let inv_size = vec2<f32>(1.0) / max(vp.size, vec2<f32>(1.0));
    let min_uv = inv_size * 0.5;
    let max_uv = vec2<f32>(1.0) - min_uv;
    let inv2s2 = 1.0 / (2.0 * max(sigma * sigma, 0.25));
    var acc_rgb = vec3<f32>(0.0);
    var acc_a = 0.0;
    var wsum = 0.0;
    for (var i = -32; i <= 32; i = i + 1) {
        if (i < -radius || i > radius) {
            continue;
        }
        let fi = f32(i);
        let w = exp(-(fi * fi) * inv2s2);
        let uv = clamp((px + dir * fi) * inv_size, min_uv, max_uv);
        let s = textureSample(src_tex, src_samp, uv);
        acc_rgb = acc_rgb + s.rgb * (s.a * w);
        acc_a = acc_a + s.a * w;
        wsum = wsum + w;
    }
    let a = acc_a / max(wsum, 1e-5);
    var rgb = vec3<f32>(0.0);
    if (acc_a > 1e-5) {
        rgb = acc_rgb / acc_a;
    }
    return vec4<f32>(rgb, a);
}

@fragment
fn fs_blur_h(in: VSOut) -> @location(0) vec4<f32> {
    let sigma = max(in.params.x, 0.5);
    let radius = clamp(i32(in.params.y), 1, 32);
    return blur_1d(in.px_pos, vec2<f32>(1.0, 0.0), sigma, radius);
}

@fragment
fn fs_blur_v(in: VSOut) -> @location(0) vec4<f32> {
    var cm = 1.0;
    if (in.clip_rect.z > 0.0 && in.clip_rect.w > 0.0) {
        let cd = rounded_box_sdf(in.px_pos - in.clip_rect.xy, in.clip_rect.zw, in.clip_radii);
        cm = clamp(0.5 - cd, 0.0, 1.0);
    }
    let d = rounded_box_sdf(in.px_pos - in.rect.xy, in.rect.zw, in.radii);
    let mask = clamp(0.5 - d, 0.0, 1.0) * cm;
    if (mask <= 0.001) {
        discard;
    }
    let sigma = max(in.params.x, 0.5);
    let radius = clamp(i32(in.params.y), 1, 32);
    let col = blur_1d(in.px_pos, vec2<f32>(0.0, 1.0), sigma, radius);
    let a = col.a * mask;
    if (a <= 0.001) {
        discard;
    }
    return vec4<f32>(col.rgb, a);
}
`
