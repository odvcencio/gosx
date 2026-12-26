package bundle

import (
	"cmp"
	"math"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/skymodel"
)

// cloudLibraryWGSL is what the build makes of scene/clouds.sel for the browser. Its
// result is premultiplied. cloudLayer in render/gpu/headless/clouds.go is the CPU copy.
const cloudLibraryWGSL = `fn gosxCloudSurface(ray:vec3f,eye:vec3f,settings:vec4f,drift:vec4f,ambient:vec3f,sunLight:vec3f,sun:vec3f,horizon:vec3f)->vec4f {
let origin = (eye + vec3<f32>(0.0, 6371000.0, 0.0));
  let b = dot(origin, ray);
  let radius = (6371000.0 + settings.y);
  let t = max((sqrt(max(fma(radius, radius, fma(b, b, (-dot(origin, origin)))), 0.0)) - b), 0.0);
  var p : vec2<f32> = (((eye.xz + (ray.xz * t)) - (drift.xy * drift.z)) / settings.z);
  var footprint : f32 = length(fwidth(p));
  var density : f32 = 0.0;
  var weight : f32 = 0.52;
  var total : f32 = 0.0;
  for (var i : i32 = 0i; (i < 5i); i = (i + 1i)) {
    if ((f32(i) >= drift.w)) {
      break;
    }
    if ((footprint >= 1.0)) {
      density = fma(weight, 0.5, density);
      total = (total + weight);
      p = ((p * 2.03) + vec2<f32>(17.1, 9.2));
      footprint = (footprint * 2.03);
      weight = (weight * 0.5);
      continue;
    }
    let filtered = (1.0 - smoothstep(0.3, 1.0, footprint));
    let q = floor(p);
    let f = fract(p);
    let blend = ((f * f) * (3.0 - (2.0 * f)));
    let selenaLib1 = fract((q * vec2<f32>(0.1031, 0.103)));
    let selenaLib2 = (selenaLib1 + dot(selenaLib1, (selenaLib1.yx + 33.33)));
    let selenaLib3 = fract(((selenaLib2.x + selenaLib2.y) * selenaLib2.x));
    let selenaLib4 = (q + vec2<f32>(1.0, 0.0));
    let selenaLib5 = fract((selenaLib4 * vec2<f32>(0.1031, 0.103)));
    let selenaLib6 = (selenaLib5 + dot(selenaLib5, (selenaLib5.yx + 33.33)));
    let selenaLib7 = fract(((selenaLib6.x + selenaLib6.y) * selenaLib6.x));
    let selenaLib8 = (q + vec2<f32>(0.0, 1.0));
    let selenaLib9 = fract((selenaLib8 * vec2<f32>(0.1031, 0.103)));
    let selenaLib10 = (selenaLib9 + dot(selenaLib9, (selenaLib9.yx + 33.33)));
    let selenaLib11 = fract(((selenaLib10.x + selenaLib10.y) * selenaLib10.x));
    let selenaLib12 = (q + vec2<f32>(1.0, 1.0));
    let selenaLib13 = fract((selenaLib12 * vec2<f32>(0.1031, 0.103)));
    let selenaLib14 = (selenaLib13 + dot(selenaLib13, (selenaLib13.yx + 33.33)));
    let selenaLib15 = fract(((selenaLib14.x + selenaLib14.y) * selenaLib14.x));
    density = fma(weight, mix(0.5, mix(mix(selenaLib3, selenaLib7, blend.x), mix(selenaLib11, selenaLib15, blend.x), blend.y), filtered), density);
    total = (total + weight);
    p = ((p * 2.03) + vec2<f32>(17.1, 9.2));
    footprint = (footprint * 2.03);
    weight = (weight * 0.5);
  }
  let threshold = (1.0 - settings.x);
  let shape = (smoothstep((threshold - 0.12), (threshold + 0.18), (density / max(total, 0.1))) * smoothstep(0.0, 0.025, settings.x));
  let tau = (shape * 3.5);
  let beer = exp((-tau));
  let powder = (1.0 - exp(((-tau) * 2.0)));
  let silver = (((pow(max(dot(ray, sun), 0.0), 32.0) * exp(((-tau) * 0.7))) * (1.0 - beer)) * 2.2);
  let lighting = ((ambient * fma(0.4, beer, 0.45)) + ((sunLight * fma(0.35, powder, silver)) * smoothstep(-0.04, 0.03, sun.y)));
  let color = mix(lighting, horizon, (1.0 - exp(((-t) * 0.000015384615384615384))));
  let alpha = (((1.0 - beer) * settings.w) * smoothstep(-0.005, 0.025, ray.y));
  return vec4<f32>((color * alpha), alpha);
}
`

// cloudWGSL adds the light that thin cloud scatters around the sun, as the WebGL2
// renderer of the browser does. Its WebGPU renderer marches a second layer instead.
// That layer stays bright at night and ends in a hard line at the horizon, and its
// pattern can differ between graphics cards.
const cloudWGSL = `
fn skyClouds(ray : vec3<f32>) -> vec4<f32> {
  let level = normalize(vec3<f32>(ray.x, 0.025, ray.z));
  let horizon = gosxPhysicalSky(level, sky.betaR, sky.betaM, vec4<f32>(sky.sun.xyz, 2.0), sky.extra.x, sky.extra.yzw) * sky.top.w;
  let cloud = gosxCloudSurface(ray, sky.eye.xyz, sky.clouds, sky.drift, sky.ambient.rgb, sky.sunLight.rgb, sky.sun.xyz, horizon);
  let phase = 0.42 / pow(max(1.5625 - 1.5 * max(dot(ray, sky.sun.xyz), 0.0), 0.01), 1.5);
  let glow = cloud.a * (1.0 - cloud.a) * phase * 0.28 * smoothstep(-0.04, 0.05, sky.sun.y);
  return vec4<f32>(cloud.rgb + sky.sunLight.rgb * glow, cloud.a);
}
`

// putClouds fills clouds to eye like sceneCloudUniformData in 16d-scene-atmosphere.ts.
func putClouds(out []float32, sky *engine.RenderSky, camera engine.RenderCamera, seconds float64) {
	clouds := sky.Clouds
	out[0], out[1] = float32(clamp01(clouds.Coverage)), float32(math.Max(100, math.Min(12000, cmp.Or(clouds.Altitude, 1500))))
	out[2], out[3] = float32(math.Max(100, math.Min(20000, cmp.Or(clouds.Scale, 3000)))), float32(clamp01(cmp.Or(clouds.Opacity, 0.85)))
	sin, cos := math.Sincos(clouds.Direction * math.Pi / 180)
	speed := math.Max(0, math.Min(100, cmp.Or(clouds.Speed, 8)))
	const octaves = 5
	out[4], out[5], out[6], out[7] = float32(sin*speed), float32(cos*speed), float32(seconds), octaves
	ambient, sun := cloudLight(sky)
	for i := range 3 {
		out[8+i], out[12+i] = float32(ambient[i]), float32(sun[i])
	}
	out[16], out[17], out[18] = float32(camera.X), float32(camera.Y), float32(camera.Z)
}

func clamp01(v float64) float64 { return math.Max(0, math.Min(1, v)) }

// cloudLight returns the light of the sky and of the sun or the moon that falls on the
// clouds, like sceneOceanUniformData and sceneOceanMoonlight in 16c-scene-shared-pbr.ts.
func cloudLight(sky *engine.RenderSky) (ambient, sun [3]float64) {
	terms := physicalSkyTerms(sky)
	terms.DiskCos = 2
	light := func(x, y, z float64) [3]float64 {
		length := math.Sqrt(x*x + y*y + z*z)
		return terms.Radiance([3]float64{x / length, y / length, z / length})
	}
	above, toward, away := light(0, 1, 0), light(terms.Sun[0], 0.08, terms.Sun[2]), light(-terms.Sun[0], 0.08, -terms.Sun[2])
	intensity := 1.0
	if sky.Intensity > 0 {
		intensity = sky.Intensity
	}
	sun = terms.SunLight()
	for i := range ambient {
		ambient[i] = intensity * (0.6*above[i] + 0.25*toward[i] + 0.15*away[i])
		sun[i] *= intensity
	}
	if sky.Night != nil {
		addMoonlight(&ambient, &sun, sky, terms)
	}
	return ambient, sun
}

func addMoonlight(ambient, sun *[3]float64, sky *engine.RenderSky, terms skymodel.Terms) {
	night, dark := sky.Night, nightDarkness(terms.Sun[1])
	if dark <= 0 || night.MoonRadius < 0 || night.MoonIntensity < 0 {
		return
	}
	lit := (1 - math.Cos(2*math.Pi*night.MoonPhase)) / 2
	clear := cloudClearance(sky.Clouds)
	light := dark * clear * cmp.Or(night.MoonIntensity, 1) * moonUp(moonDirection(*night, terms.Sun)[1])
	for i := range ambient {
		ambient[i] += [3]float64{0.02, 0.032, 0.06}[i] * light * (0.25 + 0.75*lit)
		sun[i] = sun[i]*(1-dark) + [3]float64{0.868, 1.092, 1.4}[i]*light*clear*lit*lit*lit
	}
}

// cloudClearance is how much of the light of the stars and the moon the clouds let by.
func cloudClearance(clouds *engine.RenderSkyClouds) float64 {
	if clouds == nil {
		return 1
	}
	return 1 - 0.9*clamp01(clouds.Coverage)*clamp01(cmp.Or(clouds.Opacity, 0.85))
}
