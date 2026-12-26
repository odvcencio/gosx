package bundle

import (
	"embed"
	"math"
	"math/bits"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu"
)

// The browser and the native renderer run the same shaders for a sea with a spectrum.
// client/js/scene3d-native-ocean-shaders.test.mts compares these files with the browser
// and writes them. Elio generates the kernels, and its graph ocean/webgpu/high is what
// recordSwell does.
//
//go:embed oceanfft/*.wgsl
var oceanFFT embed.FS

const (
	swellCascades   = 4
	swellLoop       = 1000.0 // seconds until the waves repeat
	swellMaxStep    = 0.25   // seconds of foam that one frame can add or fade
	swellSlot       = 256    // the alignment of an offset into a uniform buffer
	swellSurface    = 208    // bytes of OceanSpec in surface.wgsl
	swellFoamParams = 160

	foamCells    = 1024
	foamCell     = 0.5 // metres
	foamTau      = 6   // seconds; this and the next are scene.OceanFoam
	foamGain     = 0.9
	foamFar      = 240 // metres to which the surface shows the foam that lasts
	foamFarGain  = 3.5
	swellDefault = 20 // seconds of a change from one sea state to another
)

// swellCascade is one tile of waves: its size in metres, its band of wave numbers in
// radians per metre and its grid.
type swellCascade struct {
	tile, low, high float64
	n               int
}

var oceanCascades = [swellCascades]swellCascade{
	{1600, 2 * math.Pi / 1600, 0.12, 64},
	{250, 0.12, 0.8, 256},
	{37, 0.8, 5.4, 256},
	{5.3, 5.4, 37, 256},
}

// The values of a sea state that move slowly to a new one.
const (
	seaWind = iota
	seaFetch
	seaGamma
	seaSpread
	seaSwell
	seaWindDirection
	seaSwellDirection
	seaChoppiness
	seaValues
)

// seaValue goes from one value to another over the transition of the scene.
type seaValue struct {
	now, from, to, start float64
	moving               bool
}

// swellClock follows the sea from frame to frame, like the parameters of the graph do in
// the browser.
type swellClock struct {
	started        bool
	last           float64 // the time of the last frame
	step           float64 // seconds since then, at most swellMaxStep
	waves          float64 // the time of the waves
	waterX, waterZ float64 // how far the water has drifted
	values         [seaValues]seaValue
	seed           uint32
	changed        bool // the spectrum is not the one of the last frame
	origin, shift  [2]int
}

func wrap(v, length float64) float64 { return v - math.Floor(v/length)*length }

func (c *swellClock) advance(o *engine.RenderOcean, eyeX, eyeZ, seconds float64) {
	s := o.Spectrum
	first, passed := !c.started, 0.0
	if first {
		passed = seconds // a picture of a later time shows the waves of that time
	} else {
		passed = math.Max(0, seconds-c.last)
	}
	c.started, c.last, c.step = true, seconds, 0
	if !first {
		c.step = math.Min(swellMaxStep, passed)
	}
	transition := within(s.TransitionSeconds, 0.1, 600, swellDefault)
	c.changed = first || c.seed != s.Seed
	c.seed = s.Seed
	for i, to := range [seaValues]float64{
		within(s.WindSpeed, 0.5, 40, 9), within(s.Fetch, 1, 2000, 300), within(s.PeakEnhancement, 1, 7, 3.3),
		within(s.Spread, 1, 32, 8), within(s.Swell, 0, 1, 0), o.WindDirection, s.SwellDirection, within(o.Choppiness, 0, 1, 0.6),
	} {
		if c.values[i].move(to, seconds, transition, first) && i != seaChoppiness {
			c.changed = true
		}
	}
	c.waves += passed * within(s.TimeScale, 0, 4, 1)
	c.waterX += passed * s.DriftX
	c.waterZ += passed * s.DriftZ
	for i, at := range [2]float64{eyeX - c.waterX, eyeZ - c.waterZ} {
		origin := int(math.Floor(at/foamCell)) - foamCells/2
		if c.shift[i] = 0; !first {
			c.shift[i] = min(foamCells, max(-foamCells, origin-c.origin[i]))
		}
		c.origin[i] = origin
	}
}

// move goes on toward a value and says whether that changed anything.
func (v *seaValue) move(to, seconds, transition float64, first bool) bool {
	if first {
		*v = seaValue{now: to, to: to}
		return true
	}
	if to != v.to {
		v.from, v.to, v.start, v.moving = v.now, to, seconds, true
	}
	if !v.moving {
		return false
	}
	before, share := v.now, math.Min(1, math.Max(0, (seconds-v.start)/transition))
	v.now, v.moving = v.from+(v.to-v.from)*share, share < 1
	if !v.moving {
		v.now = v.to
	}
	return v.now != before
}

// swellStep is one dispatch.
type swellStep struct {
	kernel     gpu.ComputePipeline
	group      gpu.BindGroup
	workgroups int
	spectrum   bool // runs only for a new spectrum
}

// swellKernels are the compute pipelines, in the order of swellKernelFiles.
type swellKernels [len(swellKernelFiles)]gpu.ComputePipeline

const (
	kernelSpectrum = iota
	kernelEvolve
	kernelAssemble
	kernelMip
	kernelFoam
	kernelTransform // rows and columns of 64, then of 256
)

var swellKernelFiles = [...]struct{ file, entry string }{
	{"spectrum", "ocean_spectrum"}, {"evolve", "ocean_evolve"}, {"assemble", "ocean_assemble"}, {"mip", "ocean_mip"}, {"foam", "ocean_foam"},
	{"fft64", "fft_rows"}, {"fft64", "fft_cols"}, {"fft256", "fft_rows"}, {"fft256", "fft_cols"},
}

// swell is the simulation of a sea with a spectrum.
type swell struct {
	clock    swellClock
	waiting  bool // no submitted frame has made the newest spectrum yet
	kernels  swellKernels
	steps    []swellStep
	foamMips []swellStep
	foam     [2]swellStep // from the first buffer to the second and back
	turn     int
	buffers  []gpu.Buffer
	textures []gpu.Texture
	groups   []gpu.BindGroup
	params   gpu.Buffer // a slot for each different block
	surface  gpu.Buffer
	sampler  gpu.Sampler
	shows    []gpu.BindGroupEntry // what a surface reads
	bound    gpu.BindGroup        // group 1 of a surface, from shows
	boundTo  *oceanSurface
}

// The slots of params: two for each cascade, then foam, assembly and the mip levels.
const (
	slotFoam     = 2 * swellCascades
	slotAssemble = slotFoam + 1
	slotMips     = slotAssemble + swellCascades
	swellSlots   = slotMips + 6 + 8 + 10
)

// prepareSwell brings the waves to the time of the frame and writes what the shaders read.
func (r *Renderer) prepareSwell(b *engine.RenderBundle, ocean *engine.RenderOcean, surface *oceanSurface, seconds float64) error {
	s := &r.swell
	if s.shows == nil {
		if err := r.buildSwell(); err != nil {
			r.destroySwell()
			return err
		}
	}
	if s.boundTo != surface {
		if s.bound != nil {
			s.bound.Destroy()
		}
		s.bound, s.boundTo = nil, nil
		bound, err := r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: surface.pipeline.GetBindGroupLayout(1), Entries: s.shows, Label: "bundle.ocean.waves.bindgroup"})
		if err != nil {
			return err
		}
		s.bound, s.boundTo = bound, surface
	}
	s.clock.advance(ocean, b.Camera.X, b.Camera.Z, seconds)
	s.waiting = s.waiting || s.clock.changed
	r.writeSwell(ocean)
	return nil
}

func (r *Renderer) writeSwell(ocean *engine.RenderOcean) {
	s, c := &r.swell, &r.swell.clock
	queue := r.device.Queue()
	value := func(i int) float32 { return float32(c.values[i].now) }
	angle := func(i int) float32 { return float32(math.Pi/2 - c.values[i].now*math.Pi/180) }
	lambda := value(seaChoppiness)

	surface := [swellSurface / 4]float32{
		16: 1 / (foamCells * foamCell), 17: 1, 18: float32(ocean.Spectrum.FoamThreshold), 19: foamFarGain,
		20: float32(math.Max(0.3, 0.14*c.values[seaWind].now*c.values[seaWind].now/9.81)),
		21: float32(wrap(c.waterX, foamCells*foamCell)), 22: float32(wrap(c.waterZ, foamCells*foamCell)), 23: foamFar,
	}
	foam := make([]byte, swellFoamParams)
	putUint32s(foam, foamCells, swellCascades, 0, 0, uint32(int32(c.origin[0])), uint32(int32(c.origin[1])), uint32(int32(c.shift[0])), uint32(int32(c.shift[1])))
	putFloat32s(foam[32:56], []float32{float32(c.step), foamTau, float32(ocean.Spectrum.FoamThreshold), foamGain, lambda, foamCell})

	for i, cascade := range oceanCascades {
		if c.changed {
			block := make([]byte, 64)
			putUint32s(block, uint32(cascade.n), uint32(i), c.seed, 0)
			putFloat32s(block[16:], []float32{value(seaWind), value(seaFetch), value(seaGamma), value(seaSpread), value(seaSwell),
				angle(seaWindDirection), angle(seaSwellDirection), float32(cascade.tile), float32(cascade.low), float32(cascade.high), swellLoop, 0})
			queue.WriteBuffer(s.params, 2*i*swellSlot, block)
		}
		block := make([]byte, 32)
		putUint32s(block, uint32(cascade.n))
		putFloat32s(block[16:], []float32{float32(wrap(c.waves, swellLoop)), float32(cascade.tile), swellLoop, 0})
		queue.WriteBuffer(s.params, (2*i+1)*swellSlot, block)
		block = make([]byte, 32)
		putUint32s(block, uint32(cascade.n))
		putFloat32s(block[16:20], []float32{lambda})
		queue.WriteBuffer(s.params, (slotAssemble+i)*swellSlot, block)

		putUint32s(foam[64+4*i:], uint32(cascade.n))
		putFloat32s(foam[80+4*i:84+4*i], []float32{float32(cascade.tile)})
		for axis, origin := range c.origin {
			at := 96 + 16*axis + 4*i
			putFloat32s(foam[at:at+4], []float32{float32(wrap(float64(origin)*foamCell, cascade.tile))})
		}
		copy(surface[4*i:], []float32{float32(cascade.tile), float32(math.Sqrt(cascade.low * cascade.high)), float32(cascade.n), 1})
		// Texel j holds the water at j, and the sampler finds it at j + 0.5.
		half := cascade.tile / float64(2*cascade.n)
		copy(surface[24+4*i:], []float32{float32(wrap(c.waterX, cascade.tile) - half), float32(wrap(c.waterZ, cascade.tile) - half)})
	}
	queue.WriteBuffer(s.params, slotFoam*swellSlot, foam)
	data := make([]byte, swellSurface)
	putFloat32s(data, surface[:])
	queue.WriteBuffer(s.surface, 0, data)
}

// recordSwell runs the simulation: the spectrum when it changed, the waves of this moment
// and their inverse transform, the textures with their mip levels, and the foam.
func (r *Renderer) recordSwell(enc gpu.CommandEncoder) {
	s := &r.swell
	if r.oceanDrawn == nil || !r.oceanDrawn.waves {
		return
	}
	run := func(step swellStep) {
		pass := enc.BeginComputePass()
		pass.SetPipeline(step.kernel)
		pass.SetBindGroup(0, step.group)
		pass.DispatchWorkgroups(step.workgroups, 1, 1)
		pass.End()
	}
	for _, step := range s.steps {
		if !step.spectrum || s.waiting {
			run(step)
		}
	}
	run(s.foam[s.turn])
	s.turn = 1 - s.turn
	for _, step := range s.foamMips {
		run(step)
	}
}

// keepSwell notes that the frame was submitted. A frame that fails, for example without a
// surface to draw on, leaves its spectrum to the next one.
func (r *Renderer) keepSwell() {
	if r.oceanDrawn != nil && r.oceanDrawn.waves {
		r.swell.waiting = false
	}
}

// kernelBuilds returns what builds the kernels that are missing.
func (s *swell) kernelBuilds(device gpu.Device) (builds []func() error) {
	for i, kernel := range swellKernelFiles {
		if s.kernels[i] != nil {
			continue
		}
		builds = append(builds, func() error {
			source, err := oceanFFT.ReadFile("oceanfft/" + kernel.file + ".wgsl")
			if err != nil {
				return err
			}
			shader, err := device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: string(source), Label: "bundle.ocean." + kernel.file})
			if err != nil {
				return err
			}
			made, err := device.CreateComputePipeline(gpu.ComputePipelineDesc{Module: shader, EntryPoint: kernel.entry, AutoLayout: true, Label: "bundle.ocean." + kernel.entry})
			if err == nil {
				s.kernels[i] = made
			}
			return err
		})
	}
	return builds
}

func (r *Renderer) buildSwell() error {
	s := &r.swell
	b := swellBuilder{r: r, s: s}
	s.params = b.buffer("params", swellSlots*swellSlot, gpu.BufferUsageUniform|gpu.BufferUsageCopyDst)
	s.surface = b.buffer("surface", swellSurface, gpu.BufferUsageUniform|gpu.BufferUsageCopyDst)
	// Textures of the same size share the blocks of their mip levels.
	mipSlot := func(n int) int {
		switch n {
		case 64:
			return slotMips
		case 256:
			return slotMips + 6
		}
		return slotMips + 14
	}
	// levels makes the steps that shrink a texture to its smaller sizes.
	levels := func(tex gpu.Texture, n int) (steps []swellStep) {
		for level := 1; n>>level > 0; level++ {
			size := n >> level
			steps = append(steps, b.step(kernelMip, (size*size+63)/64, false,
				b.block(mipSlot(n)+level-1, 16),
				gpu.BindGroupEntry{Binding: 1, TextureView: b.level(tex, level-1)},
				gpu.BindGroupEntry{Binding: 2, TextureView: b.level(tex, level)}))
		}
		return steps
	}
	var slopes, displacements [swellCascades]gpu.Texture
	var fields [swellCascades]gpu.Buffer
	for i, cascade := range oceanCascades {
		n := cascade.n
		texels := n * n
		wave := b.buffer("h0", texels*16, gpu.BufferUsageStorage)
		omega := b.buffer("omega", texels*4, gpu.BufferUsageStorage)
		first := b.buffer("fieldA", texels*16, gpu.BufferUsageStorage)
		second := b.buffer("fieldB", texels*16, gpu.BufferUsageStorage)
		fields[i] = second
		displacements[i], slopes[i] = b.texture("displacement", n), b.texture("slope", n)
		groups, transform := (texels+63)/64, kernelTransform
		if n == 256 {
			transform += 2
		}
		s.steps = append(s.steps,
			b.step(kernelSpectrum, groups, true, b.block(2*i, 64), storage(1, wave, texels*16), storage(2, omega, texels*4)),
			b.step(kernelEvolve, groups, false, b.block(2*i+1, 32), storage(1, wave, texels*16), storage(2, omega, texels*4),
				storage(3, first, texels*16), storage(4, second, texels*16)))
		for _, field := range [...]gpu.Buffer{first, second} {
			for axis := range 2 {
				s.steps = append(s.steps, b.step(transform+axis, n, false, storage(0, field, texels*16)))
			}
		}
		s.steps = append(s.steps, b.step(kernelAssemble, groups, false, b.block(slotAssemble+i, 32),
			storage(1, first, texels*16), storage(2, second, texels*16),
			gpu.BindGroupEntry{Binding: 3, TextureView: b.level(displacements[i], 0)},
			gpu.BindGroupEntry{Binding: 4, TextureView: b.level(slopes[i], 0)}))
		s.steps = append(s.steps, levels(displacements[i], n)...)
		s.steps = append(s.steps, levels(slopes[i], n)...)
	}

	const foamBytes = foamCells * foamCells * 4
	states := [2]gpu.Buffer{b.buffer("foam", foamBytes, gpu.BufferUsageStorage), b.buffer("foam", foamBytes, gpu.BufferUsageStorage)}
	noWake := b.buffer("noWake", 16, gpu.BufferUsageStorage)
	foamTexture := b.texture("foam", foamCells)
	for i := range s.foam {
		entries := []gpu.BindGroupEntry{b.block(slotFoam, swellFoamParams), storage(1, states[i], foamBytes)}
		for j, cascade := range oceanCascades {
			entries = append(entries, storage(2+j, fields[j], cascade.n*cascade.n*16))
		}
		entries = append(entries, storage(6, states[1-i], foamBytes),
			gpu.BindGroupEntry{Binding: 7, TextureView: b.level(foamTexture, 0)}, storage(8, noWake, 16))
		s.foam[i] = b.step(kernelFoam, foamCells*foamCells/64, false, entries...)
	}
	s.foamMips = levels(foamTexture, foamCells)
	if b.err != nil {
		return b.err
	}
	for _, n := range [...]int{64, 256, foamCells} {
		for level := 1; n>>level > 0; level++ {
			block := make([]byte, 16)
			// The view of the source has one level, so its level is always 0.
			putUint32s(block, 0, uint32(n>>level), uint32(n>>level))
			r.device.Queue().WriteBuffer(s.params, (mipSlot(n)+level-1)*swellSlot, block)
		}
	}
	return r.showSwell(displacements, slopes, foamTexture)
}

func storage(binding int, buffer gpu.Buffer, size int) gpu.BindGroupEntry {
	return gpu.BindGroupEntry{Binding: binding, Buffer: buffer, Size: size}
}

// showSwell lists what a surface reads of the simulation.
func (r *Renderer) showSwell(displacements, slopes [swellCascades]gpu.Texture, foam gpu.Texture) error {
	s := &r.swell
	var err error
	if s.sampler, err = r.device.CreateSampler(gpu.SamplerDesc{
		MagFilter: gpu.FilterLinear, MinFilter: gpu.FilterLinear, MipmapFilter: gpu.FilterLinear,
		AddressU: gpu.AddressRepeat, AddressV: gpu.AddressRepeat, AddressW: gpu.AddressRepeat, Label: "bundle.ocean.waves.sampler",
	}); err != nil {
		return err
	}
	nothing := r.fallbackTexture.view // no wakes: the surface multiplies them by zero
	entries := []gpu.BindGroupEntry{
		{Binding: 0, Buffer: s.surface, Size: swellSurface}, {Binding: 1, Sampler: s.sampler},
		{Binding: 10, TextureView: foam.CreateView()}, {Binding: 11, TextureView: nothing}, {Binding: 12, TextureView: nothing},
	}
	for i := range displacements {
		entries = append(entries, gpu.BindGroupEntry{Binding: 2 + i, TextureView: displacements[i].CreateView()},
			gpu.BindGroupEntry{Binding: 6 + i, TextureView: slopes[i].CreateView()})
	}
	s.shows = entries
	return nil
}

// swellBuilder makes resources until the first error and keeps them for destroySwell.
type swellBuilder struct {
	r   *Renderer
	s   *swell
	err error
}

func (b *swellBuilder) buffer(name string, size int, usage gpu.BufferUsage) gpu.Buffer {
	if b.err != nil {
		return nil
	}
	made, err := b.r.device.CreateBuffer(gpu.BufferDesc{Size: size, Usage: usage, Label: "bundle.ocean." + name})
	if err != nil {
		b.fail(err)
		return nil
	}
	b.s.buffers = append(b.s.buffers, made)
	return made
}

func (b *swellBuilder) texture(name string, n int) gpu.Texture {
	if b.err != nil {
		return nil
	}
	made, err := b.r.device.CreateTexture(gpu.TextureDesc{Width: n, Height: n, MipLevelCount: bits.Len(uint(n)), Format: gpu.FormatRGBA16Float,
		Usage: gpu.TextureUsageTextureBinding | gpu.TextureUsageStorageBinding, Label: "bundle.ocean." + name})
	if err != nil {
		b.fail(err)
		return nil
	}
	b.s.textures = append(b.s.textures, made)
	return made
}

func (b *swellBuilder) level(tex gpu.Texture, level int) gpu.TextureView {
	if b.err != nil {
		return nil
	}
	return tex.CreateViewDesc(gpu.TextureViewDesc{Dimension: gpu.TextureViewDimension2D, BaseMipLevel: level, MipLevelCount: 1, ArrayLayerCount: 1})
}

func (b *swellBuilder) block(slot, size int) gpu.BindGroupEntry {
	return gpu.BindGroupEntry{Buffer: b.s.params, Offset: slot * swellSlot, Size: size}
}

func (b *swellBuilder) step(kernel int, workgroups int, spectrum bool, entries ...gpu.BindGroupEntry) swellStep {
	if b.err != nil {
		return swellStep{}
	}
	group, err := b.r.device.CreateBindGroup(gpu.BindGroupDesc{Layout: b.s.kernels[kernel].GetBindGroupLayout(0), Entries: entries, Label: "bundle.ocean.simulation"})
	if err != nil {
		b.fail(err)
		return swellStep{}
	}
	b.s.groups = append(b.s.groups, group)
	return swellStep{kernel: b.s.kernels[kernel], group: group, workgroups: workgroups, spectrum: spectrum}
}

func (b *swellBuilder) fail(err error) {
	if b.err == nil {
		b.err = err
	}
}

func (r *Renderer) destroySwell() {
	s := &r.swell
	if s.bound != nil {
		s.bound.Destroy()
	}
	if s.sampler != nil {
		s.sampler.Destroy()
	}
	for _, group := range s.groups {
		group.Destroy()
	}
	for _, buffer := range s.buffers {
		buffer.Destroy()
	}
	for _, texture := range s.textures {
		texture.Destroy()
	}
	*s = swell{kernels: s.kernels}
}
