package bundle

import (
	"cmp"
	"math"
	"strconv"
	"strings"

	"m31labs.dev/gosx/assetpipe/ktx2"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

const (
	maxEnvironmentProbes = 4
	// probeCubes is how many cubes the probe textures hold: the light of the whole
	// scene comes first, then one cube per probe.
	probeCubes = 1 + maxEnvironmentProbes
)

// environmentProbeBlock is the part of the scene uniform that describes the
// probes. info.x is how many volumes there are, and info.y is one when
// panoramaTexture holds a BRDF table for them.
type environmentProbeBlock struct {
	info    [4]float32
	volumes [maxEnvironmentProbes]probeVolume
}

// probeVolume mirrors ProbeVolume in litWGSL.
type probeVolume struct {
	influenceMinFade      [4]float32
	influenceMaxIntensity [4]float32
	projectionMinCube     [4]float32
	projectionMax         [4]float32
	positionMaxLod        [4]float32
}

// imageProbes holds the cubes of the probes. They stay until a scene names other
// files.
type imageProbes struct {
	files [probeCubes][3]string
	// key names this set of cubes in the key of the bind groups.
	key                  string
	radiance, irradiance *textureResources
	brdf                 *textureResources
	levels               int
	loaded               [maxEnvironmentProbes]bool
}

func (p *imageProbes) release() {
	if p.radiance != nil {
		p.radiance.tex.Destroy()
	}
	if p.irradiance != nil {
		p.irradiance.tex.Destroy()
	}
	*p = imageProbes{}
}

// forget drops the cubes when one of the BRDF tables is the texture at key, so the next
// frame finds the new table.
func (p *imageProbes) forget(key string) {
	for _, files := range p.files {
		if strings.TrimSpace(files[2]) == key {
			p.release()
			return
		}
	}
}

// addProbes puts the light of the probes beside that of env. Without a usable probe
// env stays as it is.
func (r *Renderer) addProbes(env environmentTextures, settings engine.RenderEnvironment, probes []engine.RenderEnvironmentProbe) environmentTextures {
	if len(probes) == 0 {
		r.imageProbes.release()
		return env
	}
	if len(probes) > maxEnvironmentProbes {
		r.notePlaceholder(probes[maxEnvironmentProbes].ID, "the native renderer uses the first four environment probes only")
		probes = probes[:maxEnvironmentProbes]
	}
	if env.levels == 0 && env.key != fallbackEnvironmentKey {
		r.imageProbes.release()
		r.notePlaceholder(probes[0].ID, "the native renderer ignores environment probes beside a cube environment map; use baked image light or a panorama for the whole scene")
		return env
	}
	var baked engine.RenderIBL
	if env.levels < 0 {
		baked = settings.IBL
	}
	files := [probeCubes][3]string{{baked.Radiance, baked.Irradiance, baked.BRDFLUT}}
	for i := range probes {
		light := &probes[i].IBL
		files[i+1] = [3]string{light.Radiance, light.Irradiance, light.BRDFLUT}
	}
	if r.imageProbes.files != files {
		r.imageProbes.release()
		r.imageProbes = r.loadProbes(baked, probes)
		r.probeSets++
		r.imageProbes.files, r.imageProbes.key = files, "\x00probes"+strconv.Itoa(r.probeSets)
	}
	if r.imageProbes.radiance == nil {
		return env
	}
	env.probes = &r.imageProbes
	env.key += r.imageProbes.key
	return env
}

// loadProbes reads the cubes of every probe. A probe whose files cannot be used is
// reported and left out.
func (r *Renderer) loadProbes(baked engine.RenderIBL, probes []engine.RenderEnvironmentProbe) imageProbes {
	var out imageProbes
	var radiance, irradiance [probeCubes]*ktx2.Image
	if baked.Radiance != "" {
		radiance[0], irradiance[0] = readBakedCube(baked.Radiance), readBakedCube(baked.Irradiance)
		if radiance[0] == nil || irradiance[0] == nil {
			r.notePlaceholder(probes[0].ID, "the native renderer needs the image light of the scene as files or data URLs of half floats to add environment probes to it")
			return out
		}
	}
	for i, probe := range probes {
		light, around := readBakedCube(probe.IBL.Radiance), readBakedCube(probe.IBL.Irradiance)
		brdf := r.bakedTexture(probe.IBL.BRDFLUT)
		if light == nil || around == nil || len(around.Levels) != 1 || !textureIs2D(brdf) {
			r.notePlaceholder(probe.ID, "the native renderer could not read the image light of this environment probe; it needs a radiance cube and an irradiance cube of half floats and a BRDF table, as KTX2 files or data URLs")
			continue
		}
		if !sameCube(cmp.Or(radiance[0], radiance[1], radiance[2], radiance[3], light), light) ||
			!sameCube(cmp.Or(irradiance[0], irradiance[1], irradiance[2], irradiance[3], around), around) {
			r.notePlaceholder(probe.ID, "the cubes of this environment probe do not have the size and mip levels of the others, so the native renderer ignores it")
			continue
		}
		radiance[i+1], irradiance[i+1], out.loaded[i] = light, around, true
		out.brdf = cmp.Or(out.brdf, brdf)
		out.levels = len(light.Levels)
	}
	if out.brdf == nil {
		return out
	}
	var err error
	if out.radiance, err = r.uploadProbeCubes(radiance, "bundle.probes.radiance"); err == nil {
		out.irradiance, err = r.uploadProbeCubes(irradiance, "bundle.probes.irradiance")
	}
	if err != nil {
		out.release()
		r.notePlaceholder(probes[0].ID, "the native renderer could not store the environment probes: "+err.Error())
	}
	return out
}

// readBakedCube returns the half-float cube at url, or nil.
func readBakedCube(url string) *ktx2.Image {
	url = strings.TrimSpace(url)
	if url == "" {
		return nil
	}
	data, ok := readTextureSource(url)
	if !ok {
		return nil
	}
	img, err := ktx2.Parse(data)
	if err != nil || checkKTX2(img) != nil || img.Format != ktx2.VkFormatR16G16B16A16Sfloat || img.Faces != 6 || img.Layers > 1 {
		return nil
	}
	return img
}

func sameCube(a, b *ktx2.Image) bool {
	return a.Width == b.Width && len(a.Levels) == len(b.Levels)
}

func (r *Renderer) uploadProbeCubes(cubes [probeCubes]*ktx2.Image, label string) (*textureResources, error) {
	first := cmp.Or(cubes[0], cubes[1], cubes[2], cubes[3], cubes[4])
	tex, err := r.device.CreateTexture(gpu.TextureDesc{
		Width: first.Width, Height: first.Height, DepthOrArrayLayers: probeCubes * 6, MipLevelCount: len(first.Levels),
		Format: gpu.FormatRGBA16Float, Usage: gpu.TextureUsageTextureBinding | gpu.TextureUsageCopyDst, Label: label,
	})
	if err != nil {
		return nil, err
	}
	for i, cube := range cubes {
		if cube == nil {
			continue
		}
		for level, mip := range cube.Levels {
			pitch, rows := mip.RowPitch(cube.Format), mip.BlockRows(cube.Format)
			for face := range 6 {
				r.device.Queue().WriteTextureLevelLayer(tex, level, i*6+face, mip.Bytes[face*pitch*rows:(face+1)*pitch*rows], pitch, rows, mip.Width, mip.Height)
			}
		}
	}
	return &textureResources{tex: tex, view: tex.CreateViewDesc(gpu.TextureViewDesc{
		Format: gpu.FormatRGBA16Float, Dimension: gpu.TextureViewDimensionCubeArray, MipLevelCount: len(first.Levels), ArrayLayerCount: probeCubes * 6,
	}), viewDimension: gpu.TextureViewDimensionCubeArray, format: gpu.FormatRGBA16Float, mipLevelCount: len(first.Levels)}, nil
}

// cubeArrayView returns a view of one cube as an array, which the lit shaders read.
func (t *textureResources) cubeArrayView() gpu.TextureView {
	if t.arrayView == nil {
		t.arrayView = t.tex.CreateViewDesc(gpu.TextureViewDesc{
			Format: t.format, Dimension: gpu.TextureViewDimensionCubeArray, MipLevelCount: max(1, t.mipLevelCount), ArrayLayerCount: 6,
		})
	}
	return t.arrayView
}

// probeBlock describes the probes that light something in this frame.
func (r *Renderer) probeBlock(env environmentTextures, probes []engine.RenderEnvironmentProbe) environmentProbeBlock {
	var block environmentProbeBlock
	if env.probes == nil {
		return block
	}
	count := 0
	for i, probe := range probes[:min(len(probes), maxEnvironmentProbes)] {
		if !env.probes.loaded[i] {
			continue
		}
		volume, ok := newProbeVolume(probe)
		if !ok {
			r.notePlaceholder(probe.ID, "the native renderer ignores this environment probe, because its boxes are empty or its position is not inside the projection box")
			continue
		}
		r.clearPlaceholder(probe.ID)
		volume.projectionMinCube[3] = float32(i + 1)
		volume.positionMaxLod[3] = float32(env.probes.levels - 1)
		block.volumes[count] = volume
		count++
	}
	block.info[0] = float32(count)
	if env.levels <= 0 {
		block.info[1] = 1
	}
	return block
}

func newProbeVolume(probe engine.RenderEnvironmentProbe) (probeVolume, bool) {
	projection := probe.Influence
	if probe.Projection != nil {
		projection = *probe.Projection
	}
	fade, intensity := probe.BlendDistance, probe.Intensity
	if fade == 0 {
		fade = 0.5
	}
	if intensity == 0 {
		intensity = 1
	}
	v := probeVolume{
		influenceMinFade:      probeCorner(probe.Influence.Min, fade),
		influenceMaxIntensity: probeCorner(probe.Influence.Max, intensity),
		projectionMinCube:     probeCorner(projection.Min, 0),
		projectionMax:         probeCorner(projection.Max, 0),
		positionMaxLod:        probeCorner(probe.Position, 0),
	}
	for _, values := range [...][4]float32{v.influenceMinFade, v.influenceMaxIntensity, v.projectionMinCube, v.projectionMax, v.positionMaxLod} {
		for _, value := range values {
			if !(math.Abs(float64(value)) <= math.MaxFloat32) {
				return v, false
			}
		}
	}
	for axis := range 3 {
		if !(v.influenceMinFade[axis] < v.influenceMaxIntensity[axis] &&
			v.projectionMinCube[axis] < v.positionMaxLod[axis] && v.positionMaxLod[axis] < v.projectionMax[axis]) {
			return v, false
		}
	}
	return v, v.influenceMinFade[3] > 0 && v.influenceMaxIntensity[3] >= 0
}

func probeCorner(p [3]float64, w float64) [4]float32 {
	return [4]float32{float32(p[0]), float32(p[1]), float32(p[2]), float32(w)}
}

func (b *environmentProbeBlock) pack(out []byte) {
	putFloat32s(out[:16], b.info[:])
	for i := range b.volumes {
		v, at := &b.volumes[i], out[16+i*80:]
		putFloat32s(at[:16], v.influenceMinFade[:])
		putFloat32s(at[16:32], v.influenceMaxIntensity[:])
		putFloat32s(at[32:48], v.projectionMinCube[:])
		putFloat32s(at[48:64], v.projectionMax[:])
		putFloat32s(at[64:80], v.positionMaxLod[:])
	}
}
