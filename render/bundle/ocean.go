package bundle

import (
	"cmp"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"sync"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// oceanBrowserWGSL is WGSL_SCENE_OCEAN of the WebGPU renderer of the browser, with the
// marks that oceanWGSL fills in.
const oceanBrowserWGSL = `struct Ocean { viewProj: mat4x4f, p: array<vec4f, 35> };
@group(0) @binding(0) var<uniform> ocean: Ocean;
@group(0) @binding(1) var oceanSampler: sampler;
@group(0) @binding(2) var bathymetry: texture_2d<f32>;
fn oceanFloor(xz: vec2f) -> f32 {
if(ocean.p[6].z<0.5){return -1e4;}
let uv=(xz-ocean.p[5].xy)/(ocean.p[5].zw-ocean.p[5].xy); if(any(uv<vec2f(0))||any(uv>vec2f(1))){return -1e4;}
let r=textureSampleLevel(bathymetry,oceanSampler,uv,0.0).r;
  if (ocean.p[6].z > 1.5) { let s = 2.0 * r - 1.0; return sign(s) * s * s * ocean.p[6].y + ocean.p[6].x; }
  return mix(ocean.p[6].x, ocean.p[6].y, r);
}
fn oceanShore(xz: vec2f) -> f32 { let uv=(xz-ocean.p[5].xy)/(ocean.p[5].zw-ocean.p[5].xy); if(ocean.p[23].x<=0.0||ocean.p[6].z<0.5||any(uv<vec2f(0))||any(uv>vec2f(1))){return 1e4;} return (0.5-textureSampleLevel(bathymetry,oceanSampler,uv,0.0).g)*2.0*ocean.p[23].x; }
struct OceanVertex { @builtin(position) position: vec4f, @location(0) world: vec3f, @location(1) normal: vec3f,
  @location(2) jacobian: f32, @location(3) crest: f32, @location(4) depth0: f32 };
@vertex fn vertexMain(@builtin(vertex_index) id: u32) -> OceanVertex {
  let segs = u32(ocean.p[8].y);
  let quad = id / 6u; let corner = id - quad * 6u;
  var ring = quad / segs; var seg = quad - ring * segs;
  if (corner == 1u || corner == 3u || corner == 4u) { ring += 1u; }
  if (corner == 2u || corner == 4u || corner == 5u) { seg += 1u; }
  let r = ocean.p[8].z * (exp(ocean.p[8].w * f32(ring)) - 1.0);
  let a = f32(seg) / f32(segs) * 6.28318530718;
  let xz = floor(ocean.p[7].xz * 0.5) * 2.0 + r * vec2f(cos(a), sin(a));
  let level = ocean.p[0].x; let t = ocean.p[0].z;
  let depth0 = level - oceanFloor(xz);
  var p = vec3f(xz.x, level, xz.y); var dx = vec3f(1.0, 0.0, 0.0); var dz = vec3f(0.0, 0.0, 1.0);
  var amp = 0.0;
  let waves = i32(ocean.p[6].w);
  for (var i = 0; i < 6; i++) {
    if (i >= waves) { break; }
    let w0 = ocean.p[9 + i * 2]; let w1 = ocean.p[10 + i * 2];
    let shoal = smoothstep(0.0, 1.2, depth0 * w0.z);
    let A = w1.x * shoal; let QA = w1.y * shoal;
    let th = w0.z * dot(w0.xy, xz) - w0.w * t + w1.z;
    let s = sin(th); let c = cos(th); let kA = w0.z * A; let kQA = w0.z * QA;
    p += vec3f(QA * w0.x * c, A * s, QA * w0.y * c);
    dx += vec3f(-kQA * w0.x * w0.x * s, kA * w0.x * c, -kQA * w0.x * w0.y * s);
    dz += vec3f(-kQA * w0.x * w0.y * s, kA * w0.y * c, -kQA * w0.y * w0.y * s);
    amp += A;
  }
  let ph = fract(t * ocean.p[0].w / 9.0 + 0.15 * sin(xz.x * 0.07 + 1.3) + 0.08 * sin(xz.x * 0.19));
  let surge = smoothstep(0.0, 0.28, ph) * (1.0 - smoothstep(0.28, 1.0, ph));
  p.y += ocean.p[4].w * 0.45 * surge * (1.0 - smoothstep(0.3, 4.0, depth0));
  var out: OceanVertex;
  out.world = p; out.normal = normalize(cross(dz, dx)); out.depth0 = depth0;
  out.jacobian = dx.x * dz.z - dx.z * dz.x;
  out.crest = select(0.5, clamp((p.y - level) / (amp * 1.2) * 0.5 + 0.5, 0.0, 1.0), amp > 0.0);
  var clip = ocean.viewProj * vec4f(p, 1.0);
  clip.z = min(clip.z, clip.w * 0.99999);
  out.position = clip;
  return out;
}
//GOSX_REFLECTION
//GOSX_CLOUD_SOURCE
fn oceanSky(d: vec3f) -> vec3f {
  if (ocean.p[26].w == 4.0) { var base = gosxPhysicalSky(d, ocean.p[28], ocean.p[29], vec4f(ocean.p[30].xyz, 2.0), ocean.p[31].x, ocean.p[31].yzw) * ocean.p[24].w; //GOSX_CLOUD_REFLECT
 return base; }
  return mix(ocean.p[25].xyz, select(ocean.p[26].xyz, ocean.p[24].xyz, d.y >= 0.0), abs(d.y)) * ocean.p[24].w;
}
fn oh(q: vec2f) -> f32 { var p = fract(q * vec2f(0.1031, 0.1030)); p += dot(p, p.yx + 33.33); return fract((p.x + p.y) * p.x); }
fn on(p: vec2f) -> f32 {
  let i = floor(p); let f = fract(p); let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(oh(i), oh(i + vec2f(1.0, 0.0)), u.x), mix(oh(i + vec2f(0.0, 1.0)), oh(i + vec2f(1.0, 1.0)), u.x), u.y);
}
fn ob(q: vec2f) -> f32 { var p = q; var v = 0.0; var a = 0.5; for (var i = 0; i < 4; i++) { v += a * on(p); p = p * 2.03 + 17.1; a *= 0.5; } return v; }
fn od(n: vec3f, xz: vec2f, t: f32, wind: vec2f) -> vec3f {
  let detail = 1.0 - smoothstep(40.0, 500.0, length(xz - ocean.p[7].xz));
  let ripple = xz + vec2f(1.5, -1.1) * (on(xz * 0.22 - wind * t * 0.12) - 0.5);
  let pixel = fwidth(ripple); if (detail <= 0.0) { return n; }
  var g = vec2f(0.0); var lambda = 1.7;
  for (var i = 0; i < 6; i++) {
    let ang = f32(i) * 2.39996;
    let D = normalize(wind * 0.65 + vec2f(cos(ang), sin(ang)));
    let k = 6.2831853 / lambda;
    let ph = k * dot(D, ripple) - sqrt(9.81 * k) * t + f32(i) * 1.7;
    let fade = 1.0 - smoothstep(0.6, 2.0, k * dot(abs(D), pixel));
    g += D * (0.035 * pow(0.83, f32(i)) * cos(ph) * fade);
    lambda *= 0.74;
  }
  return normalize(n + vec3f(-g.x, 0.0, -g.y) * detail);
}
@fragment fn fragmentMain(in: OceanVertex) -> @location(0) vec4f {
  let toCam = ocean.p[7].xyz - in.world; let dist = length(toCam); let V = toCam / dist;
  let t = ocean.p[0].z * ocean.p[0].w;
  let N = od(normalize(in.normal), in.world.xz, t, ocean.p[9].xy);
  let rough = clamp(ocean.p[2].w + 0.6 * length(fwidth(N)) + dist * 0.0003, ocean.p[2].w, 0.5);
  let depth = max(in.world.y - oceanFloor(in.world.xz), 0.0); let sd = oceanShore(in.world.xz);
  let NdV = max(dot(N, V), 1e-3);
  let L = normalize(ocean.p[34].xyz); let sunCol = ocean.p[33].xyz; let ambient = ocean.p[32].xyz;
  let F = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);
  var R = reflect(-V, N); R.y = abs(R.y);
  var refl = oceanSky(normalize(R));
  //GOSX_REFLECTION_LOOKUP
  let H = normalize(L + V);
  let NdL = max(dot(N, L), 0.0); let NdH = max(dot(N, H), 0.0);
  let al = rough * rough; let al2 = al * al; let dd = NdH * NdH * (al2 - 1.0) + 1.0;
  let k = al * 0.5; let G = (NdL / (NdL * (1.0 - k) + k)) * (NdV / (NdV * (1.0 - k) + k));
  let Fh = 0.02 + 0.98 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  var spec = min(sunCol * (al2 / (3.14159265 * dd * dd)) * G * Fh / max(4.0 * NdV, 1e-3), vec3f(select(64.0, ocean.p[33].w, ocean.p[33].w > 0.0))); let mR = max(rough * 0.42, 0.02); let mA = mR * mR; let mA2 = mA * mA; let mD = NdH * NdH * (mA2 - 1.0) + 1.0; spec = min(spec + sunCol * (mA2 / (3.14159265 * mD * mD)) * G * Fh / max(4.0 * NdV, 1e-3) * 0.35, vec3f(select(64.0, ocean.p[33].w, ocean.p[33].w > 0.0)));
  //GOSX_SUN_PATH
  let crest = in.crest * in.crest;
  let scatter = ocean.p[3].xyz * (sunCol * (0.18 * pow(clamp(dot(V, -L) * 0.5 + 0.5, 0.0, 1.0), 4.0) + 0.12 * max(dot(N, -L), 0.0)) + ambient * 0.12) * crest;
  let cl = ocean.p[1].w * select(1.0, mix(ocean.p[23].z, 1.0, smoothstep(0.0, ocean.p[23].y * 3.0, sd)), ocean.p[23].x > 0.0);
  let T = exp(-3.0 * depth * 0.5 * (1.0 + 1.0 / max(V.y, 0.08)) / cl);
  let water = mix(ocean.p[2].xyz * exp(-min(depth, cl * 2.5) * vec3f(0.44, 0.15, 0.06) * 0.5 / max(cl, 0.01)) * ambient, ocean.p[1].xyz * ambient + scatter, clamp(1.0 - exp(-depth / (cl * 0.6)), 0.0, 1.0));
  var foam = 0.0;
  if (dist < 250.0) {
    let fp = in.world.xz + vec2f(t * 0.07, t * 0.035);
    let cells = ob(fp * vec2f(0.65, 1.1)); let lace = smoothstep(0.94, 0.995, 1.0 - abs(2.0 * cells - 1.0));
    let bu = smoothstep(0.32, 0.67, ob(fp * 0.19 + vec2f(3.1)));
    foam = (1.0 - smoothstep(0.12, 0.35, in.jacobian)) * lace * bu;
    if (ocean.p[6].z > 0.5) {
      let ph = fract(t / 9.0 + 0.15 * sin(in.world.x * 0.07 + 1.3) + 0.08 * sin(in.world.x * 0.19));
      let bd = mix(1.6, 0.25, smoothstep(0.0, 0.28, ph));
      let breaker = exp(-pow((in.depth0 - bd) / 0.16, 2.0)) * (1.0 - smoothstep(0.28, 0.6, ph));
      let edge = (1.0 - smoothstep(0.0, 0.1, depth)) * smoothstep(0.002, 0.03, depth);
      let wash = (1.0 - smoothstep(0.2, 1.2, in.depth0)) * (1.0 - smoothstep(0.25, 0.95, ph)) * 0.18;
      foam = max(foam, (breaker * (0.3 + 0.7 * lace) + edge * lace + wash * lace) * bu * 1.6); if (ocean.p[23].x > 0.0) { foam = max(foam, (1.0 - smoothstep(0.0, ocean.p[23].y, sd)) * smoothstep(-0.5, 0.25, sd) * (0.45 + 0.55 * lace) * bu * 1.4); }
    }
    foam = clamp(foam * ocean.p[3].w, 0.0, 1.0) * (1.0 - smoothstep(80.0, 250.0, dist));
  }
  let fl = ocean.p[4].xyz * (ambient * 0.55 + sunCol * 0.04 * max(dot(N, L), 0.0));
  var color = water * (1.0 - T) * (1.0 - F) + refl * F + spec;
  var alpha = 1.0 - T * (1.0 - F);
  color = mix(color, fl, foam); alpha = mix(alpha, 1.0, foam);
  let sf = select(1.0, smoothstep(0.0, 0.04, depth), ocean.p[6].z > 0.5);
  let hz = normalize(vec3f(-V.x, 0.001, -V.z));
  let fog = max(1.0 - exp(-dist / (ocean.p[0].y * 0.25)), smoothstep(0.7, 0.98, dist / ocean.p[0].y));
  color = mix(color, oceanSky(hz), fog); alpha = mix(alpha, 1.0, fog);
  if (sf <= 0.0) { discard; } color *= sf; alpha *= sf;
  if (ocean.p[7].w == 0.0) {
    color = gosxEncodeSRGB(color / max(alpha, 1e-4)) * alpha;
  }
  color = min(color, vec3f(65000.0));
  return vec4f(color, alpha);
}`

// oceanWGSL completes a shader of the ocean: oceanBrowserWGSL, or oceanfft/surface.wgsl for
// a sea with a spectrum. The first 35 vectors of its uniform are those of
// the browser. The next three hold the clouds that the water reflects. drawOcean in
// render/gpu/headless/ocean.go is the CPU copy.
// mirror is the shader of the reflections, or empty for a sea without any.
func oceanWGSL(browser, mirror string) string {
	lookup, sunPath := "", ""
	if mirror != "" {
		lookup = "refl = oceanGeometryReflection(in.world, normalize(R), N, rough, refl);"
		sunPath = "spec = mix(spec, oceanSunPath(N, H, L, V, rough, sunCol), 0.35);"
	}
	source := strings.NewReplacer(
		"array<vec4f, 35>", "array<vec4f, 38>",
		"//GOSX_REFLECTION_LOOKUP", lookup, "//GOSX_REFLECTION", mirror, "//GOSX_SUN_PATH", sunPath,
		"//GOSX_CLOUD_REFLECT", "if (ocean.p[35].x > 0.0) { base = oceanClouds(d, base); }",
		"  out.position = clip;", "  clip.z = (clip.z + clip.w) * 0.5;\n  out.position = clip;", // the matrix puts the depth between -1 and 1
		"=.4", "=0.4", "(.4", "(0.4", ">.02", ">0.02", ">.001", ">0.001", // the native compiler wants the zero
		"@fragment fn fragmentMain(in: OceanVertex) -> @location(0) vec4f {", "fn oceanColor(in: OceanVertex) -> vec4f {",
	).Replace(browser)
	return physicalSkyWGSL + cloudLibraryWGSL + source + `
fn gosxEncodeSRGB(radiance : vec3f) -> vec3f {
  return vec3f(oceanEncode(radiance.r), oceanEncode(radiance.g), oceanEncode(radiance.b));
}
fn oceanEncode(light : f32) -> f32 {
  let c = max(light, 0.0);
  return select(1.055 * pow(c, 1.0 / 2.4) - 0.055, c * 12.92, c <= 0.0031308);
}
fn oceanClouds(d : vec3f, base : vec3f) -> vec3f {
  let level = normalize(vec3f(d.x, 0.025, d.z));
  let horizon = gosxPhysicalSky(level, ocean.p[28], ocean.p[29], vec4f(ocean.p[30].xyz, 2.0), ocean.p[31].x, ocean.p[31].yzw) * ocean.p[37].x;
  let c = gosxCloudSurface(d, ocean.p[7].xyz, ocean.p[35], ocean.p[36], ocean.p[32].xyz, ocean.p[33].xyz, ocean.p[30].xyz, horizon);
  return base * (1.0 - c.a) + c.rgb;
}
struct OceanTargets { @location(0) color : vec4f, @location(1) pick : u32 };
@fragment fn fragmentMain(in : OceanVertex) -> OceanTargets {
  return OceanTargets(oceanColor(in), 0u);
}
`
}

const (
	oceanVectors     = 38
	oceanUniformSize = 64 + oceanVectors*16
	oceanRings       = 192
	oceanSegments    = 256
)

type oceanLayer struct {
	oceanBuffer  gpu.Buffer
	oceanSampler gpu.Sampler
	oceanKinds   [4]oceanSurface
	oceanDrawn   *oceanSurface
	swell        swell
	// oceanImage is the source of the seabed that seabedTexture looked up last. A baked
	// shore is a data URL of 50 KB or more, too long to look up in every frame.
	oceanImage    string
	oceanImageTex *textureResources
	mirror        oceanMirror
	planar        litTarget // the scene from below the water
}

// oceanSurface draws one kind of sea.
type oceanSurface struct {
	waves, mirrors bool // it has the waves of a spectrum, it reflects the scene
	pipeline       gpu.RenderPipeline
	group          gpu.BindGroup
	reads          [4]gpu.TextureView // what group binds: the seabed, the copies of oceanMirror, planar
}

func (r *Renderer) prepareOcean(b *engine.RenderBundle, viewProj mat4, depthView gpu.TextureView, display [4]float32, width, height int, seconds float64) error {
	ocean := worldOf(b.Environment.World).Ocean
	r.oceanDrawn = nil
	if ocean == nil {
		r.releaseMirror()
		return nil
	}
	waves, mirrors := ocean.Spectrum != nil, reflectsScene(ocean)
	surface := &r.oceanKinds[0]
	if waves {
		surface = &r.oceanKinds[1]
	}
	if mirrors {
		surface = &r.oceanKinds[2]
		if waves {
			surface = &r.oceanKinds[3]
		}
	}
	surface.waves, surface.mirrors = waves, mirrors
	seabed, err := r.seabedTexture(ocean.Bathymetry)
	if err == nil {
		err = r.prepareMirror(b, ocean, viewProj, depthView, width, height)
	}
	if err == nil {
		view := r.fallbackTexture.view
		if seabed != nil {
			view = seabed.view
		}
		planar := r.planar.views[0]
		if planar == nil {
			planar = r.mirror.views[0] // the shader reads none then
		}
		err = r.buildOcean(surface, [4]gpu.TextureView{view, r.mirror.views[0], r.mirror.views[1], planar})
	}
	if err == nil && waves {
		err = r.prepareSwell(b, ocean, surface, seconds)
	}
	if err != nil {
		return fmt.Errorf("bundle.ocean: %w", err)
	}
	var block [16 + 4*oceanVectors]float32
	copy(block[:], viewProj[:])
	r.putOcean(block[16:], b, display, width, height, seconds)
	if seabed != nil {
		putSeabed(block[16:], ocean.Bathymetry)
	}
	data := make([]byte, oceanUniformSize)
	putFloat32s(data, block[:])
	r.device.Queue().WriteBuffer(r.oceanBuffer, 0, data)
	r.oceanDrawn = surface
	return nil
}

// seabedTexture finds or loads the image of the seabed. It returns nil when there is none
// or it cannot be read, and the sea is then deep, as in the browser.
func (r *Renderer) seabedTexture(seabed *engine.RenderOceanBathymetry) (*textureResources, error) {
	if _, err := r.ensureFallbackTexture(); err != nil || seabed == nil {
		return nil, err
	}
	if seabed.Src == r.oceanImage {
		return r.oceanImageTex, nil
	}
	tex, err := r.readableTexture(seabed.Src, true, "the native renderer could not read this seabed, so the sea is deep everywhere; use a PNG or JPEG file or data URL, or register the pixels with RegisterRGBATexture")
	if err == nil {
		r.oceanImage, r.oceanImageTex = seabed.Src, tex
	}
	return tex, err
}

// readableTexture finds or loads an image that a scene can do without. It returns nil
// for no URL and for one that cannot be read, which it reports with a message.
func (r *Renderer) readableTexture(url string, linear bool, message string) (*textureResources, error) {
	if url = strings.TrimSpace(url); url == "" {
		return nil, nil
	}
	for _, key := range [2]string{url, materialTextureCacheKey(url, linear)} {
		if tex := r.textureCache[key]; textureIs2D(tex) {
			return r.ensureMaterialTexture(url, linear)
		}
	}
	failed := "\x00unreadable:" + url
	if _, tried := r.textureCache[failed]; tried {
		return nil, nil
	}
	tex, ok, err := r.tryLoadTextureSource(url, textureFormatForRole(linear))
	if err != nil {
		return nil, err
	}
	if !ok {
		r.textureCache[failed] = nil
		r.notePlaceholder(url, message)
		return nil, nil
	}
	r.textureCache[materialTextureCacheKey(url, linear)] = tex
	return tex, nil
}

// buildOcean makes what a surface needs to draw, and binds the textures that it reads.
func (r *Renderer) buildOcean(surface *oceanSurface, reads [4]gpu.TextureView) error {
	var err error
	if r.oceanBuffer == nil {
		if r.oceanBuffer, err = r.device.CreateBuffer(gpu.BufferDesc{Size: oceanUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.ocean.uniform"}); err != nil {
			return err
		}
	}
	if r.oceanSampler == nil {
		if r.oceanSampler, err = r.device.CreateSampler(gpu.SamplerDesc{
			MagFilter: gpu.FilterLinear, MinFilter: gpu.FilterLinear, MipmapFilter: gpu.FilterNearest,
			AddressU: gpu.AddressClampToEdge, AddressV: gpu.AddressClampToEdge, AddressW: gpu.AddressClampToEdge, Label: "bundle.ocean.sampler",
		}); err != nil {
			return err
		}
	}
	if surface.pipeline == nil || surface.waves && slices.Contains(r.swell.kernels[:], nil) {
		var build []func() error
		if surface.pipeline == nil {
			build = append(build, func() error { return r.buildOceanSurface(surface) })
		}
		if surface.waves {
			build = append(build, r.swell.kernelBuilds(r.device)...)
		}
		if err := buildTogether(r.device, build); err != nil {
			return err
		}
	}
	if surface.group != nil && surface.reads == reads {
		return nil
	}
	if surface.group != nil {
		surface.group.Destroy()
	}
	entries := []gpu.BindGroupEntry{
		{Binding: 0, Buffer: r.oceanBuffer, Size: oceanUniformSize},
		{Binding: 1, Sampler: r.oceanSampler},
		{Binding: 2, TextureView: reads[0]},
	}
	if surface.mirrors {
		entries = append(entries, gpu.BindGroupEntry{Binding: 3, Buffer: r.mirror.uniform, Size: mirrorUniformSize},
			gpu.BindGroupEntry{Binding: 5, TextureView: reads[1]}, gpu.BindGroupEntry{Binding: 6, TextureView: reads[2]},
			gpu.BindGroupEntry{Binding: 7, TextureView: reads[3]})
	}
	surface.reads = reads
	surface.group, err = r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: surface.pipeline.GetBindGroupLayout(0), Entries: entries, Label: "bundle.ocean.bindgroup"})
	return err
}

func (r *Renderer) buildOceanSurface(surface *oceanSurface) error {
	label, source := "bundle.ocean", oceanBrowserWGSL
	if surface.waves {
		file, err := oceanFFT.ReadFile("oceanfft/surface.wgsl")
		if err != nil {
			return err
		}
		label, source = "bundle.ocean.waves", string(file)
	}
	reflections := ""
	if surface.mirrors {
		file, err := oceanFFT.ReadFile("oceanfft/reflect.wgsl")
		if err != nil {
			return err
		}
		reflections = mirrorWGSL(string(file))
	}
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: oceanWGSL(source, reflections), Label: label})
	if err != nil {
		return err
	}
	over := gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd}
	pipeline, err := r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vertexMain"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fragmentMain", Targets: []gpu.ColorTargetState{
			{Format: r.hdrFormat, Blend: &gpu.BlendState{Color: over, Alpha: over}, WriteMask: gpu.ColorWriteAll},
			// The target has only red, so green writes nothing. A click goes through the
			// water to what lies below, as in the browser.
			{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteGreen},
		}},
		Primitive:    gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
		DepthStencil: &gpu.DepthStencilState{Format: r.depthFormat, DepthWriteEnabled: true, DepthCompare: gpu.CompareLessEqual},
		AutoLayout:   true,
		Label:        label,
	})
	if err == nil {
		surface.pipeline = pipeline
	}
	return err
}

// buildTogether runs the builds beside each other where the device can, and waits. The
// shaders of a sea with a spectrum take Direct3D 12 seconds one after the other.
func buildTogether(device gpu.Device, builds []func() error) error {
	errs := make([]error, len(builds))
	background, ok := device.(gpu.BackgroundDevice)
	if !ok || len(builds) == 1 {
		for i, build := range builds {
			errs[i] = build()
		}
		return errors.Join(errs...)
	}
	var wait sync.WaitGroup
	wait.Add(len(builds))
	for i, build := range builds {
		background.Background(func() {
			defer wait.Done()
			errs[i] = build()
		})
	}
	wait.Wait()
	return errors.Join(errs...)
}

func (r *Renderer) drawOcean(pass gpu.RenderPassEncoder) {
	if r.oceanDrawn == nil {
		return
	}
	pass.SetPipeline(r.oceanDrawn.pipeline)
	pass.SetBindGroup(0, r.oceanDrawn.group)
	if r.oceanDrawn.waves {
		pass.SetBindGroup(1, r.swell.bound)
	}
	pass.Draw(oceanRings*oceanSegments*6, 1, 0, 0)
}

func (r *Renderer) destroyOcean() {
	r.destroySwell()
	r.releaseMirror()
	r.mirror.destroy()
	r.planar.destroy()
	for _, kernel := range r.swell.kernels {
		if kernel != nil {
			kernel.Destroy()
		}
	}
	for _, surface := range r.oceanKinds {
		if surface.group != nil {
			surface.group.Destroy()
		}
		if surface.pipeline != nil {
			surface.pipeline.Destroy()
		}
	}
	if r.oceanSampler != nil {
		r.oceanSampler.Destroy()
	}
	if r.oceanBuffer != nil {
		r.oceanBuffer.Destroy()
	}
	r.oceanLayer = oceanLayer{}
}

// within limits an authored value like the scene does. Zero stands for the default.
func within(v, low, high, standard float64) float64 {
	if v == 0 || math.IsNaN(v) {
		return standard
	}
	return math.Max(low, math.Min(high, v))
}

// putOcean fills the vectors of the ocean like sceneOceanUniformData in
// 16c-scene-shared-pbr.ts for its high quality.
func (r *Renderer) putOcean(out []float32, b *engine.RenderBundle, display [4]float32, width, height int, seconds float64) {
	o := worldOf(b.Environment.World).Ocean
	extent := within(o.Extent, 100, 20000, 4000)
	put := func(at int, values ...float64) {
		for i, v := range values {
			out[at+i] = float32(v)
		}
	}
	put(0, o.Level, extent, seconds, within(o.Speed, 0, 4, 1))
	for i, c := range [4]struct {
		color, standard string
		last            float64
	}{
		{o.DeepColor, "#03141f", within(o.Clarity, 0.5, 40, 4)},
		{o.ShallowColor, "#1f6f78", within(o.Roughness, 0.01, 0.5, 0.06)},
		{o.ScatterColor, "#2fa58f", within(o.Foam, 0, 1, 0.6)},
		{o.FoamColor, "#e9eef0", within(o.Surf, 0, 1, 0.5)},
	} {
		color := parseCSSColor(cmp.Or(c.color, c.standard), [3]float32{})
		put(4+4*i, linearizeSRGB(float64(color[0])), linearizeSRGB(float64(color[1])), linearizeSRGB(float64(color[2])), c.last)
	}
	out[27] = float32(len(oceanWaveRatio))
	put(28, b.Camera.X, b.Camera.Y, b.Camera.Z)
	const inner = 0.35
	put(32, oceanRings, oceanSegments, inner, math.Log(extent/inner+1)/oceanRings)
	putOceanWaves(out[36:84], o)

	// The water reflects the gradient of a sky that shows a picture.
	sky := engine.RenderSky{Mode: "gradient", TopColor: "#6d8fb0", HorizonColor: "#c8d6e0", BottomColor: "#c8d6e0"}
	if own := worldOf(b.Environment.World).Sky; own != nil {
		sky = *own
		if sky.Mode != "physical" {
			sky.Mode = "gradient"
		}
	}
	under := *b
	under.Environment.World = &engine.RenderWorld{Sky: &sky}
	view, _ := r.skyUniform(&under, environmentTextures{}, display, width, height, seconds)
	copy(out[84:128], view[:44])
	out[31] = 1 - view[24] // the sky says whether to encode, the ocean whether not to
	put(92, 0, 0, 1, 0)    // no shore
	light := skyLight{toward: [3]float64{0.3, 0.6, -0.74}}
	if sky.Mode == "physical" {
		light = lightOfSky(&sky)
		copy(out[140:148], view[56:64])
		out[148] = out[99]
		if sky.Night != nil {
			out[99] *= float32(1 - 0.85*nightDarkness(physicalSkyTerms(&sky).Sun[1]))
		}
	} else {
		for i := range light.ambient {
			light.ambient[i] = float64(view[15]) * (0.6*float64(view[12+i]) + 0.4*float64(view[16+i]))
		}
	}
	put(128, light.ambient[:]...)
	put(132, light.sun[0], light.sun[1], light.sun[2], light.highlight)
	put(136, light.toward[:]...)
}

// putSeabed adds the vectors for a seabed that has loaded.
func putSeabed(out []float32, b *engine.RenderOceanBathymetry) {
	out[20], out[21], out[22], out[23] = float32(b.MinX), float32(b.MinZ), float32(b.MaxX), float32(b.MaxZ)
	out[24], out[25], out[26] = float32(b.MinHeight), float32(b.MaxHeight), 1
	if b.Encoding == "signed-sqrt" {
		out[24], out[25], out[26] = 0, float32(math.Max(math.Abs(b.MinHeight), math.Abs(b.MaxHeight))), 2
	}
	if b.ShoreDistance > 0 {
		out[92], out[93], out[94] = float32(b.ShoreDistance), float32(cmp.Or(b.ShoreFoam, 3)), float32(cmp.Or(b.ShoreTurbidity, 0.35))
	}
}

// The waves of scene/ocean_waves.json.
var (
	oceanWaveRatio  = [6]float64{1, 0.73, 0.53, 0.39, 0.28, 0.21}
	oceanWaveAngle  = [6]float64{0, 0.38, -0.46, 0.83, -0.95, 1.4}
	oceanWaveWeight = [6]float64{1, 0.62, 0.42, 0.28, 0.19, 0.13}
)

func putOceanWaves(out []float32, o *engine.RenderOcean) {
	height, length := within(o.WaveHeight, 0.05, 6, 0.8), within(o.WaveLength, 2, 120, 18)
	chop, speed := within(o.Choppiness, 0, 1, 0.6), within(o.Speed, 0, 4, 1)
	var weights float64
	for _, w := range oceanWaveWeight {
		weights += w * w
	}
	const count = float64(len(oceanWaveRatio))
	for i, ratio := range oceanWaveRatio {
		sin, cos := math.Sincos(o.WindDirection*math.Pi/180 + oceanWaveAngle[i])
		k := 2 * math.Pi / (length * ratio)
		phase := math.Mod(float64(i)*0.6180339887, 1) * 2 * math.Pi
		for j, v := range [7]float64{sin, cos, k, math.Sqrt(9.81*k) * speed, oceanWaveWeight[i] * height / math.Sqrt(8*weights), chop / (k * count), phase} {
			out[8*i+j] = float32(v)
		}
	}
}
