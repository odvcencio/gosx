package bundle

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/skymodel"
	"m31labs.dev/gosx/render/gpu"
)

// physicalSkyWGSL is the WGSL that sceneSkyPhysicalShaderSource in
// 16c-scene-shared-pbr.ts gives the browser. internal/skymodel is the Go copy.
const physicalSkyWGSL = `fn gosxPhysicalSky(dir: vec3f, betaR: vec4f, betaM: vec4f, sun: vec4f, g: f32, tint: vec3f) -> vec3f {
let zenith=acos(clamp(dir.y,0.0,1.0));
let inv=1.0/(cos(zenith)+0.15*pow(93.885-zenith*57.29577951,-1.253));
let fex=exp(-(betaR.xyz*(8400.0*inv)+betaM.xyz*(1250.0*inv)));
let ct=dot(dir,sun.xyz);
let rPhase=0.0596831*(1.0+ct*ct);
let g2=g*g;
let mPhase=0.0795775*(1.0-g2)/pow(max(1.0-2.0*g*ct+g2,1e-6),1.5);
let scatter=(betaR.xyz*rPhase+betaM.xyz*mPhase)/max(betaR.xyz+betaM.xyz,vec3f(1e-30));
var lin=pow(max(betaR.w*scatter*(1.0-fex),vec3f(0.0)),vec3f(1.5));
lin=lin*mix(vec3f(1.0),pow(max(betaR.w*scatter*fex,vec3f(0.0)),vec3f(0.5)),clamp(pow(max(1.0-sun.y,0.0),5.0),0.0,1.0));
var disk=0.0;
if(sun.w<=1.0){disk=smoothstep(sun.w,sun.w+0.00002,ct);}
let l0=0.1*fex+betaR.w*19000.0*fex*disk;
let c=(lin+l0)*0.04+vec3f(0.0,0.0003,0.00075);
var rad=pow(max(c,vec3f(0.0)),vec3f(1.0/(1.2+1.2*betaM.w)));
if(tint.z>0.0){rad=rad*(1.0-tint.z*smoothstep(0.2, 1.0, dir.y));}
if(tint.y>0.0){
let hi=floor(tint.x/65536.0);
let mid=floor(tint.x/256.0)-hi*256.0;
let lo=tint.x-floor(tint.x/256.0)*256.0;
let tc=pow(vec3f(hi,mid,lo)/255.0,vec3f(2.2));
let d2=dir.xz;
let s2=sun.xz;
let face=0.5+0.5*dot(d2,s2)/sqrt(max(dot(d2,d2)*dot(s2,s2),1e-12));
let k=pow(1.0-max(dir.y,0.0),3.0)*face*tint.y;
rad=rad*(1.0-k)+tc*k;
}
return rad;
}
`

// nightSkyWGSL is WGSL_SCENE_SKY_NIGHT in the WebGPU renderer of the browser: the
// stars, and the moon with its phase and halo.
const nightSkyWGSL = `fn gosxNightHash(x0: u32) -> u32 { var x = x0; x ^= x >> 16u; x *= 0x7feb352du; x ^= x >> 15u; x *= 0x846ca68bu; return x ^ (x >> 16u); }
fn gosxNightRand(x: u32) -> f32 { return f32(gosxNightHash(x) >> 8u) / 16777216.0; }
fn gosxNightSky(ray: vec3f, moon: vec4f, star: vec4f, ph: vec4f, px: f32) -> vec3f {
var c = vec3f(0.0); let ct = dot(ray, moon.xyz); var edge = 0.0;
if (ph.z > 0.0 && ct > 0.0) {
let sinR = sqrt(max(1.0 - moon.w * moon.w, 1e-8));
let right = normalize(cross(moon.xyz, vec3f(0.0, 1.0, 0.0)) + vec3f(1e-6, 0.0, 0.0));
let d = vec2f(dot(ray, right), dot(ray, cross(right, moon.xyz))) / sinR;
let r = length(d); let aa = max(px / sinR, 1e-4);
edge = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
let lit = smoothstep(-0.03, 0.06, dot(vec3f(d, sqrt(max(1.0 - r * r, 0.0))), vec3f(ph.x, 0.0, -ph.y)));
c += edge * ph.z * 1.5 * vec3f(1.0, 0.97, 0.9) * (0.82 + 0.18 * sin(d.x * 5.3 + d.y * 2.1) * sin(d.y * 4.7 - d.x * 1.3)) * (0.006 + 0.994 * lit);
}
let ang = sqrt(max(2.0 * (1.0 - ct), 0.0));
c += ph.w * vec3f(0.5, 0.65, 1.0) * (0.5 * exp(-ang * 18.0) + 0.05 * exp(-ang * 4.0));
if (star.x > 0.0) {
let a = abs(ray);
var uv = ray.xy / a.z; var fid = select(5.0, 4.0, ray.z > 0.0);
if (a.x >= a.y && a.x >= a.z) { uv = ray.yz / a.x; fid = select(1.0, 0.0, ray.x > 0.0); }
else if (a.y >= a.z) { uv = ray.xz / a.y; fid = select(3.0, 2.0, ray.y > 0.0); }
let g = (uv * 0.5 + 0.5) * 64.0; let cell = clamp(floor(g), vec2f(0.0), vec2f(63.0)); let f = g - cell; let cc = (cell + 0.5) / 32.0 - 1.0;
let k = 1.0 + dot(cc, cc);
let key = u32(cell.x) + 64u * u32(cell.y) + 4096u * u32(fid) + 24576u * u32(star.z);
if (gosxNightRand(key) < star.y / (k * sqrt(k))) {
let pos = 0.2 + 0.6 * vec2f(gosxNightRand(key ^ 0x68bc21ebu), gosxNightRand(key ^ 0x02e5be93u));
var mag = gosxNightRand(key ^ 0x9e3779b9u); mag *= mag; mag *= mag;
let dist = length(f - pos) / (32.0 * k); let rad = px * (1.1 + 0.8 * mag);
c += star.x * (1.0 - edge) * smoothstep(0.0, 0.1, ray.y) * exp(-1.5 * dist * dist / (rad * rad)) * (0.12 + 0.88 * mag) * mix(vec3f(1.0, 0.82, 0.66), vec3f(0.7, 0.82, 1.0), gosxNightRand(key ^ 0x85ebca6bu));
}
}
return c + star.w * vec3f(0.004, 0.007, 0.014) * (1.2 - 0.6 * clamp(ray.y, 0.0, 1.0));
}
`

// skyWGSL follows WGSL_SCENE_SKY in the WebGPU renderer of the browser. drawSky in
// render/gpu/headless/sky.go is its CPU copy.
const skyWGSL = physicalSkyWGSL + nightSkyWGSL + cloudLibraryWGSL + cloudWGSL + `
struct Sky {
  right   : vec4<f32>, // w = half width of the picture, one unit away
  up      : vec4<f32>, // w = half height
  forward : vec4<f32>, // w = turn of the environment
  top     : vec4<f32>, // w = intensity
  horizon : vec4<f32>, // w = mip level
  bottom  : vec4<f32>, // w = source, see skySource
  output  : vec4<f32>, // x = encode sRGB
  betaR   : vec4<f32>, // w = light of the sun
  betaM   : vec4<f32>, // w = fade of the sun
  sun     : vec4<f32>, // w = cosine of the disk, 2 without one
  extra   : vec4<f32>, // x = g, y = packed tint, z = tint strength, w = darkening
  moon    : vec4<f32>, // w = cosine of the disk, 2 without one
  stars   : vec4<f32>, // x = light, y = density, z = seed, w = night
  phase   : vec4<f32>, // x = sine, y = cosine, z = light of the disk, w = halo
  clouds  : vec4<f32>, // x = coverage, 0 without clouds, y = altitude, z = scale, w = opacity
  drift   : vec4<f32>, // xy = speed, z = time, w = octaves
  ambient : vec4<f32>, // light of the sky on the clouds
  sunLight : vec4<f32>,
  eye     : vec4<f32>,
};

@group(0) @binding(0) var<uniform> sky   : Sky;
@group(0) @binding(1) var skySampler     : sampler;
@group(0) @binding(2) var skyImage       : texture_2d<f32>;
@group(0) @binding(3) var skyCube        : texture_cube<f32>;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) ndc       : vec2<f32>,
};

struct FSOut {
  @location(0) color  : vec4<f32>,
  @location(1) pickId : u32,
};

@vertex
fn vs_main(@builtin(vertex_index) i : u32) -> VSOut {
  var corners = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  var out : VSOut;
  out.pos = vec4<f32>(corners[i], 1.0, 1.0);
  out.ndc = corners[i];
  return out;
}

fn encodeChannel(c : f32) -> f32 {
  return select(1.055 * pow(c, 1.0 / 2.4) - 0.055, c * 12.92, c <= 0.0031308);
}

@fragment
fn fs_main(in : VSOut) -> FSOut {
  let ray = normalize(sky.forward.xyz + sky.right.xyz * in.ndc.x * sky.right.w + sky.up.xyz * in.ndc.y * sky.up.w);
  let pixelAngle = length(dpdx(ray));
  var color = sky.horizon.rgb;
  if (sky.bottom.w == 0.0) {
    var pole = sky.bottom.rgb;
    if (ray.y >= 0.0) { pole = sky.top.rgb; }
    color = mix(sky.horizon.rgb, pole, abs(ray.y));
  }
  if (sky.bottom.w == 1.0 || sky.bottom.w == 2.0) {
    let c = cos(sky.forward.w);
    let s = sin(sky.forward.w);
    let d = vec3<f32>(ray.x * c + ray.z * s, ray.y, ray.z * c - ray.x * s);
    if (sky.bottom.w == 1.0) {
      let uv = vec2<f32>(atan2(d.z, d.x) / 6.28318530718 + 0.5, 0.5 - asin(clamp(d.y, -1.0, 1.0)) / 3.14159265359);
      color = textureSampleLevel(skyImage, skySampler, uv, sky.horizon.w).rgb;
    } else {
      color = textureSampleLevel(skyCube, skySampler, d, sky.horizon.w).rgb;
    }
  }
  if (sky.bottom.w == 4.0) {
    color = gosxPhysicalSky(ray, sky.betaR, sky.betaM, sky.sun, sky.extra.x, sky.extra.yzw);
    if (sky.stars.x > 0.0 || sky.stars.w > 0.0 || sky.phase.z > 0.0) {
      color = color * (1.0 - 0.85 * sky.stars.w) + gosxNightSky(ray, sky.moon, sky.stars, sky.phase, pixelAngle) / max(sky.top.w, 0.001);
    }
  }
  color = clamp(color * sky.top.w, vec3<f32>(0.0), vec3<f32>(65000.0));
  if (sky.output.x > 0.5) {
    color = vec3<f32>(encodeChannel(color.r), encodeChannel(color.g), encodeChannel(color.b));
  }
  if (sky.clouds.x > 0.0) {
    var cloud = skyClouds(ray);
    if (sky.output.x > 0.5) {
      let own = cloud.rgb / max(cloud.a, 1e-5);
      cloud = vec4<f32>(vec3<f32>(encodeChannel(own.r), encodeChannel(own.g), encodeChannel(own.b)) * cloud.a, cloud.a);
    }
    color = min(cloud.rgb + color * (1.0 - cloud.a), vec3<f32>(65000.0));
  }
  var out : FSOut;
  out.color = vec4<f32>(color, 1.0);
  out.pickId = 0u;
  return out;
}
`

// The sources of the color, with the numbers of the browser.
const (
	skyFromStops   = 0
	skyFromImage   = 1
	skyFromCube    = 2
	skyFromHorizon = 3
	skyFromModel   = 4
)

const skyUniformSize = 19 * 16

// skyLayer draws behind the scene. It is built on first use.
type skyLayer struct {
	skyPipeline gpu.RenderPipeline
	skyBuffer   gpu.Buffer
	skyBindGrp  gpu.BindGroup
	skyKey      string
	skyDrawn    bool
}

// prepareSky uploads the sky of the frame. The queue takes no writes during the
// main pass, so it runs before.
func (r *Renderer) prepareSky(b *engine.RenderBundle, env environmentTextures, display [4]float32, width, height int, seconds float64) error {
	block, ok := r.skyUniform(b, env, display, width, height, seconds)
	r.skyDrawn = ok
	if !ok {
		return nil
	}
	if err := r.buildSky(); err != nil {
		return fmt.Errorf("bundle.sky: %w", err)
	}
	if r.skyBindGrp == nil || r.skyKey != env.key {
		group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
			Layout: r.skyPipeline.GetBindGroupLayout(0),
			Entries: []gpu.BindGroupEntry{
				{Binding: 0, Buffer: r.skyBuffer, Size: skyUniformSize},
				{Binding: 1, Sampler: r.panoramaSampler},
				{Binding: 2, TextureView: env.panorama.view},
				{Binding: 3, TextureView: env.cube.view},
			},
			Label: "bundle.sky.bindgroup",
		})
		if err != nil {
			return fmt.Errorf("bundle.sky: %w", err)
		}
		if r.skyBindGrp != nil {
			r.skyBindGrp.Destroy()
		}
		r.skyBindGrp, r.skyKey = group, env.key
	}
	data := make([]byte, skyUniformSize)
	putFloat32s(data, block[:])
	r.device.Queue().WriteBuffer(r.skyBuffer, 0, data)
	return nil
}

func (r *Renderer) buildSky() error {
	if r.skyBuffer == nil {
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: skyUniformSize, Usage: gpu.BufferUsageUniform | gpu.BufferUsageCopyDst, Label: "bundle.sky.uniform"})
		if err != nil {
			return err
		}
		r.skyBuffer = buffer
	}
	if r.skyPipeline != nil {
		return nil
	}
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: skyWGSL, Label: "bundle.sky"})
	if err != nil {
		return err
	}
	r.skyPipeline, err = r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main"},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{
			{Format: r.hdrFormat, WriteMask: gpu.ColorWriteAll},
			{Format: gpu.FormatR32Uint, WriteMask: gpu.ColorWriteAll},
		}},
		Primitive:    gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
		DepthStencil: &gpu.DepthStencilState{Format: r.depthFormat, DepthCompare: gpu.CompareAlways},
		AutoLayout:   true,
		Label:        "bundle.sky",
	})
	return err
}

func (r *Renderer) drawSky(pass gpu.RenderPassEncoder) {
	if r.skyDrawn {
		pass.SetPipeline(r.skyPipeline)
		pass.SetBindGroup(0, r.skyBindGrp)
		pass.Draw(3, 1, 0, 0)
	}
}

func (r *Renderer) destroySky() {
	if r.skyBindGrp != nil {
		r.skyBindGrp.Destroy()
	}
	if r.skyPipeline != nil {
		r.skyPipeline.Destroy()
	}
	if r.skyBuffer != nil {
		r.skyBuffer.Destroy()
	}
	r.skyLayer = skyLayer{}
}

// skyUniform reports false when the background is one color.
func (r *Renderer) skyUniform(b *engine.RenderBundle, env environmentTextures, display [4]float32, width, height int, seconds float64) ([skyUniformSize / 4]float32, bool) {
	var out [skyUniformSize / 4]float32
	sky := worldOf(b.Environment.World).Sky
	if sky == nil || sky.Mode != "gradient" && sky.Mode != "environment" && sky.Mode != "physical" {
		return out, false
	}
	// The rays of an orthographic camera are parallel.
	var spread, aspect float64
	if b.Camera.Mode != "orthographic" && b.Camera.Mode != orthoCamera2DModeString {
		spread, aspect = math.Tan(cameraFOV(b.Camera)/2), float64(width)/float64(max(1, height))
	}
	axes := cameraViewToWorldRotation(b.Camera)
	copy(out[0:3], axes[0:3])
	copy(out[4:7], axes[4:7])
	out[3], out[7] = float32(spread*aspect), float32(spread)
	for i := range 3 {
		out[8+i] = -axes[8+i]
	}
	out[11] = float32(b.Environment.EnvRotation)

	horizon := parseCSSColor(sky.HorizonColor, [3]float32{0.5, 0.6, 0.7})
	for stop, color := range [3][3]float32{parseCSSColor(sky.TopColor, horizon), horizon, parseCSSColor(sky.BottomColor, horizon)} {
		for i, v := range color {
			out[12+4*stop+i] = float32(linearizeSRGB(float64(v)))
		}
	}
	out[15] = 1
	if sky.Intensity > 0 {
		out[15] = float32(sky.Intensity)
	}
	switch sky.Mode {
	case "environment":
		var levels int
		out[23], levels = r.skySource(b.Environment, env)
		out[19] = float32(math.Max(0, math.Min(1, sky.Blur)) * float64(max(1, levels)-1))
	case "physical":
		out[23] = skyFromModel
		putPhysicalSky(out[28:], sky)
		if sky.Night != nil {
			putNightSky(out[44:], *sky.Night, [3]float64{float64(out[36]), float64(out[37]), float64(out[38])}, cloudClearance(sky.Clouds))
		}
		if sky.Clouds != nil && sky.Clouds.Coverage > 0 {
			putClouds(out[56:], sky, b.Camera, seconds)
		}
	}
	// Without SRGBColors the scene works with screen colors.
	if display[2] > 0 || !r.srgbColors {
		out[24] = 1
	}
	return out, true
}

// putPhysicalSky fills betaR to extra like sceneSkyPhysicalParams in
// 16c-scene-shared-pbr.ts.
func putPhysicalSky(out []float32, sky *engine.RenderSky) {
	terms := physicalSkyTerms(sky)
	for i := range 3 {
		out[i], out[4+i], out[8+i] = float32(terms.BetaR[i]), float32(terms.BetaM[i]), float32(terms.Sun[i])
	}
	out[3], out[7], out[11] = float32(terms.SunE), float32(terms.SunFade), float32(terms.DiskCos)
	out[12], out[14], out[15] = float32(terms.G), float32(terms.TintStrength), float32(terms.Darken)
	// The color is one number, which a float32 holds exactly.
	out[13] = float32(terms.Tint[0]<<16 | terms.Tint[1]<<8 | terms.Tint[2])
}

func physicalSkyTerms(sky *engine.RenderSky) skymodel.Terms {
	sun := sky.SunDirection
	length := math.Hypot(math.Hypot(sun[0], sun[1]), sun[2])
	if !(length > 1e-9) || math.IsInf(length, 0) {
		// Six degrees above the horizon.
		sun, length = [3]float64{0, math.Sin(6 * math.Pi / 180), -math.Cos(6 * math.Pi / 180)}, 1
	}
	for i := range sun {
		sun[i] /= length
	}
	params := skymodel.Params{Sun: sun, Turbidity: sky.Turbidity, Rayleigh: sky.Rayleigh, Mie: sky.MieCoefficient, MieG: sky.MieDirectionalG,
		SunDiskRadius: sky.SunDiskRadius, ZenithDarken: sky.ZenithDarken}
	if tint, ok := tryParseCSSColor(sky.HorizonTint); ok {
		params.TintStrength = sky.HorizonTintStrength
		for i, v := range tint {
			params.Tint[i] = int(math.Round(float64(v) * 255))
		}
	}
	return skymodel.New(params)
}

// nightDarkness is 1 when the sun is 18 degrees below the horizon.
func nightDarkness(sunHeight float64) float64 {
	v := math.Max(0, math.Min(1, (0.02-sunHeight)/0.33))
	return v * v * (3 - 2*v)
}

// putNightSky fills moon, stars and phase like sceneSkyNightParams in
// 16c-scene-shared-pbr.ts, for a unit vector toward the sun. The clouds let the share
// clear of the light by.
func putNightSky(out []float32, night engine.RenderSkyNight, sun [3]float64, clear float64) {
	moon := moonDirection(night, sun)
	for i := range moon {
		out[i] = float32(moon[i])
	}
	out[3] = 2

	dark := nightDarkness(sun[1])
	if night.StarDensity >= 0 && night.StarBrightness >= 0 {
		out[4] = float32(dark * clear * cmp.Or(night.StarBrightness, 1))
	}
	out[5], out[6], out[7] = float32(cmp.Or(night.StarDensity, 0.5)), float32(night.StarSeed%9973), float32(dark)

	sin, cos := math.Sincos(2 * math.Pi * (night.MoonPhase - math.Floor(night.MoonPhase)))
	out[8], out[9] = float32(sin), float32(cos)
	if night.MoonRadius < 0 || night.MoonIntensity < 0 {
		return
	}
	out[3] = float32(math.Cos(cmp.Or(night.MoonRadius, 0.9) * math.Pi / 180))
	// By day the moon stays a pale disk.
	light := cmp.Or(night.MoonIntensity, 1) * clear * moonUp(moon[1])
	out[10] = float32(light * (0.3 + 0.7*dark))
	out[11] = float32(light * math.Pow((1-cos)/2, 1.5) * dark)
}

// moonUp fades the light of the moon as it sets.
func moonUp(height float64) float64 {
	v := math.Max(0, math.Min(1, (height+0.05)/0.15))
	return v * v * (3 - 2*v)
}

func moonDirection(night engine.RenderSkyNight, sun [3]float64) [3]float64 {
	const degree = math.Pi / 180
	moon := night.MoonDirection
	length := math.Hypot(math.Hypot(moon[0], moon[1]), moon[2])
	if !(length > 1e-9) || math.IsInf(length, 0) {
		// 40 degrees above the horizon, opposite the sun.
		bearing := [2]float64{0, 1}
		if flat := math.Hypot(sun[0], sun[2]); flat > 1e-6 {
			bearing = [2]float64{-sun[0] / flat, -sun[2] / flat}
		}
		moon, length = [3]float64{bearing[0] * math.Cos(40*degree), math.Sin(40 * degree), bearing[1] * math.Cos(40*degree)}, 1
	}
	for i := range moon {
		moon[i] /= length
	}
	return moon
}

// skySource returns the source of an environment sky and its mip level count. A
// picture that could not be read leaves the horizon color, as in the browser.
func (r *Renderer) skySource(env engine.RenderEnvironment, textures environmentTextures) (float32, int) {
	url := strings.TrimSpace(env.EnvMap)
	switch {
	case textures.levels > 0:
		return skyFromImage, textures.levels
	case textures.levels < 0:
		return skyFromCube, -textures.levels
	case url == "" || slices.ContainsFunc(r.placeholders, func(d engine.RenderDiagnostic) bool { return d.Target == url }):
		return skyFromHorizon, 1
	}
	return skyFromCube, textures.cube.mipLevelCount
}
