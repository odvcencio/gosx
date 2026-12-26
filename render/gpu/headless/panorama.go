package headless

import (
	"encoding/binary"
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
)

// panoramaLight is the CPU copy of panoramaLight in litWGSL: the light that a
// surface takes from an equirectangular environment image.
func (l *sceneLighting) panoramaLight(N, mirrored, baseColor, behind, f0 [3]float32, f90 float32, specF0 [3]float32, specF90, metalness, roughness, NdotV float32) [3]float32 {
	maxLod := l.envParams[3] - 1
	fresnel := fresnelSchlickRoughness(f0, f90, NdotV, roughness)
	fdiel := fresnelSchlickRoughness(specF0, specF90, NdotV, roughness)
	kD := float32((1 - max(fdiel[0], fdiel[1], fdiel[2])) * (1 - metalness))
	diffuse := l.samplePanorama(N, maxLod)
	for i := range diffuse {
		diffuse[i] = float32(diffuse[i] * baseColor[i])
	}
	if max(behind[0], behind[1], behind[2]) > 0 {
		light := l.samplePanorama(scaleVec3(N, -1), maxLod)
		for i := range diffuse {
			diffuse[i] += float32(light[i] * behind[i])
		}
	}
	specular := l.samplePanorama(mirrored, float32(roughness*maxLod))
	fade := 1 - float32(roughness*envSpecularRoughFade)
	var out [3]float32
	for i := range out {
		light := float32(diffuse[i]*kD) + float32(specular[i]*fresnel[i]*fade)
		out[i] = float32(light * l.envParams[0])
	}
	return out
}

func fresnelSchlickRoughness(f0 [3]float32, f90, NdotV, roughness float32) [3]float32 {
	t := clamp01f(1 - NdotV)
	t2 := float32(t * t)
	k := float32(t2 * t2 * t)
	rough := float32((1 - roughness) * f90)
	var out [3]float32
	for i := range out {
		out[i] = f0[i] + float32((max(rough, f0[i])-f0[i])*k)
	}
	return out
}

func (l *sceneLighting) samplePanorama(dir [3]float32, lod float32) [3]float32 {
	d := normalize3(rotateEnvY(dir, l.envParams[1]))
	u := float32(det.Atan2(float64(d[2]), float64(d[0]))/(2*math.Pi)) + 0.5
	v := 0.5 - float32(det.Asin(float64(max(-1, min(1, d[1]))))/math.Pi)
	return l.panorama.sampleLevel(u, v, lod)
}

// sampleLevel is textureSampleLevel with linear filters, for a sampler that
// repeats along u, unless b is clamped, and stops at the edges along v.
func (b textureBinding) sampleLevel(u, v, lod float32) [3]float32 {
	if b.tex == nil || b.tex.width <= 0 || b.tex.height <= 0 {
		return [3]float32{1, 1, 1}
	}
	lod = max(0, min(lod, float32(b.tex.mipLevels-1)))
	level := int(lod)
	color := b.sampleOneLevel(u, v, level)
	if t := lod - float32(level); t > 0 {
		next := b.sampleOneLevel(u, v, level+1)
		for i := range color {
			color[i] = mix(color[i], next[i], t)
		}
	}
	return color
}

func (b textureBinding) sampleOneLevel(u, v float32, level int) [3]float32 {
	width, height := mipSize(b.tex.width, b.tex.height, level)
	x := float32(u*float32(width)) - 0.5
	y := float32(v*float32(height)) - 0.5
	x0, y0 := math.Floor(float64(x)), math.Floor(float64(y))
	tx, ty := x-float32(x0), y-float32(y0)
	left, right := wrapTextureIndex(int(x0), width), wrapTextureIndex(int(x0)+1, width)
	if b.clamped {
		left, right = clampIndex(int(x0), width), clampIndex(int(x0)+1, width)
	}
	top, bottom := clampIndex(int(y0), height), clampIndex(int(y0)+1, height)
	if b.tiled {
		top, bottom = wrapTextureIndex(int(y0), height), wrapTextureIndex(int(y0)+1, height)
	}
	c00, c10 := b.tex.levelTexel(level, b.layer, left, top), b.tex.levelTexel(level, b.layer, right, top)
	c01, c11 := b.tex.levelTexel(level, b.layer, left, bottom), b.tex.levelTexel(level, b.layer, right, bottom)
	var out [3]float32
	for i := range out {
		out[i] = mix(mix(c00[i], c10[i], tx), mix(c01[i], c11[i], tx), ty)
	}
	return out
}

// levelTexel reads one texel of a mip level in linear light. Formats that the
// device cannot decode read as black.
func (t *Texture) levelTexel(level, layer, x, y int) [3]float32 {
	width, height := mipSize(t.width, t.height, level)
	at := (textureLayer(t, layer)*height+y)*width + x
	data := t.levelData(level)
	switch t.format {
	case gpu.FormatRGBA16Float:
		if at = at * 8; at+8 <= len(data) {
			return [3]float32{halfToFloat32(binary.LittleEndian.Uint16(data[at:])), halfToFloat32(binary.LittleEndian.Uint16(data[at+2:])), halfToFloat32(binary.LittleEndian.Uint16(data[at+4:]))}
		}
	case gpu.FormatRGBA8UnormSRGB:
		if at = at * 4; at+4 <= len(data) {
			return [3]float32{srgbLinear[data[at]], srgbLinear[data[at+1]], srgbLinear[data[at+2]]}
		}
	case gpu.FormatRGBA8Unorm:
		if at = at * 4; at+4 <= len(data) {
			return [3]float32{float32(data[at]) / 255, float32(data[at+1]) / 255, float32(data[at+2]) / 255}
		}
	}
	return [3]float32{}
}
