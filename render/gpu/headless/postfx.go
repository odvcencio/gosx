package headless

import (
	"image"
	"image/color"
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/render/gpu"
)

// Post effects run over the same color and depth inputs as the native
// renderer. Keep tone mapping and the final display transfer here so
// build-time posters and the first live frame agree on bright highlights.

// postFragment shades one pixel of a fullscreen pass. uv runs from zero to one
// across the destination, with v zero at the top row, which is the orientation
// the fullscreen triangle in every bundle shader produces.
type postFragment func(uv [2]float32) [3]float32

// postTarget is the destination of a fullscreen pass: either the surface
// framebuffer or one colour texture.
type postTarget struct {
	img  *image.RGBA
	tex  *Texture
	w, h int
}

// postDestination resolves the single colour attachment of a fullscreen pass.
// It reports false when the pass stores nothing, so a discarded pass costs no
// per-pixel work.
func (r *RenderPassEncoder) postDestination() (postTarget, bool) {
	for _, att := range r.desc.ColorAttachments {
		if att.StoreOp == gpu.StoreOpDiscard {
			continue
		}
		if _, ok := att.View.(*SurfaceView); ok {
			fb := r.device.framebuffer
			if fb == nil {
				return postTarget{}, false
			}
			bounds := fb.Bounds()
			return postTarget{img: fb, w: bounds.Dx(), h: bounds.Dy()}, true
		}
		if view, ok := att.View.(*TextureView); ok && view.owner != nil {
			return postTarget{tex: view.owner, w: view.owner.width, h: view.owner.height}, true
		}
	}
	return postTarget{}, false
}

// runPostPass evaluates shade once per destination pixel.
//
// The loop walks the destination, not the source, because a pass may downsample:
// the bloom bright pass reads a full-resolution target and writes a half-size
// one. Sampling by destination uv keeps that case right with no special case.
//
// Alpha is one. Every bundle post shader returns vec4(colour, 1.0).
//
// The store applies the sRGB transfer when the destination attachment is an
// sRGB texture (see encodesSRGB), as hardware would on store.
// encodesSRGB reports whether storing into this destination performs the
// sRGB transfer on real hardware: a texture does exactly when it was created
// with an sRGB format. The surface framebuffer does not — the device
// advertises a non-sRGB surface format (see PreferredSurfaceFormat), so
// bundle's software encoding is the display transfer there, and intermediate
// linear attachments (HDR, LDR post-FX) store verbatim.
func (dst postTarget) encodesSRGB() bool {
	if dst.tex != nil {
		return isSRGBFormat(dst.tex.format)
	}
	return false
}

// encodeSRGBChannel applies the sRGB transfer to one linear channel.
func encodeSRGBChannel(v float32) float32 {
	if v <= 0.0031308 {
		return float32(v * 12.92)
	}
	return float32(1.055*det.Pow(float64(v), 1.0/2.4)) - 0.055
}

// srgbEncodeByte is encodeSRGBChannel for an already-quantized linear byte.
func srgbEncodeByte(b uint8) uint8 {
	return clampByte(encodeSRGBChannel(float32(b) / 255))
}

// isSRGBFormat reports whether a texture format carries the sRGB transfer.
func isSRGBFormat(f gpu.TextureFormat) bool {
	switch f {
	case gpu.FormatRGBA8UnormSRGB, gpu.FormatBGRA8UnormSRGB:
		return true
	}
	return false
}

func runPostPass(dst postTarget, shade postFragment) {
	if dst.w <= 0 || dst.h <= 0 || shade == nil {
		return
	}
	inRows(dst.h, dst.w*dst.h, func(first, step int) { shadeRows(dst, shade, first, step) })
}

// shadeRows fills the first row and every step-th one after it.
func shadeRows(dst postTarget, shade postFragment, first, step int) {
	invW := 1 / float32(dst.w)
	invH := 1 / float32(dst.h)
	for y := first; y < dst.h; y += step {
		v := float32((float32(y) + 0.5) * invH)
		for x := 0; x < dst.w; x++ {
			rgb := shade([2]float32{float32((float32(x) + 0.5) * invW), v})
			if dst.encodesSRGB() {
				for i := range rgb {
					rgb[i] = encodeSRGBChannel(rgb[i])
				}
			}
			out := color.RGBA{
				R: clampByte(rgb[0]),
				G: clampByte(rgb[1]),
				B: clampByte(rgb[2]),
				A: 255,
			}
			if dst.img != nil {
				bounds := dst.img.Bounds()
				dst.img.SetRGBA(bounds.Min.X+x, bounds.Min.Y+y, out)
				continue
			}
			writeTextureRGBA(dst.tex, -1, x, y, out)
			if dst.tex != nil && dst.tex.format == gpu.FormatRGBA16Float {
				writeTextureHalf(dst.tex, -1, x, y, [4]float32{rgb[0], rgb[1], rgb[2], 1})
			}
		}
	}
}

// postFragmentFor returns the fragment stage of one fullscreen pass, or nil
// when this backend does not run that pass.
//
// The labels are the pass labels render/bundle records, not the pipeline
// labels. Both exist and they differ: the present pipeline is "bundle.present"
// and its pass is "bundle.present.compose".
//
// dst carries the destination size, which each stage needs to pick its sampler.
// Read newPostSampler for why.
func postFragmentFor(label string, bg *BindGroup, dst postTarget) postFragment {
	if bg == nil {
		return nil
	}
	switch label {
	case "bundle.present", "bundle.present.compose", "bundle.postfx.toneCurve":
		return newComposePresentFragment(bg, dst)
	case "bundle.postfx.dof":
		return newDepthPostFragment(bg, dst)
	case "bundle.postfx.reflections":
		return newReflectionFragment(bg, dst)
	case "bundle.postfx.subsurface":
		return newSubsurface(bg, dst)
	case "bundle.postfx.contacts":
		return newContactFragment(bg, dst)
	case "bundle.postfx.occlusion":
		return newGroundTruthFragment(bg, dst)
	case "bundle.godRays.trace":
		return newRayTrace(bg, dst)
	case "bundle.postfx.godRays":
		return newRayAdd(bg, dst)
	case "bundle.postfx.sharpen":
		return newSharpen(bg, dst)
	case "bundle.postfx.grain":
		return newGrain(bg, dst)
	case "bundle.postfx.motionBlur":
		return newMotionBlur(bg, dst)
	case "bundle.postfx.smaa":
		return newSMAABlend(bg, dst)
	case "bundle.fxaa311", "bundle.postfx.edges":
		return newFXAAFragment(bg, dst)
	case "bundle.postfx.temporalStore", "bundle.postfx.final":
		return newPostSampler(postBindTexture(bg, 0), dst).at
	case "bundle.postfx.vignette":
		return newVignetteFragment(bg, dst)
	case "bundle.postfx.colorGrade":
		return newColorGradeFragment(bg, dst)
	case "bundle.bloom.bright":
		return newBrightPassFragment(bg, dst)
	case "bundle.bloom.blurH", "bundle.bloom.blurV":
		return newBlurFragment(bg, dst)
	}
	return nil
}

// postSampler reads one bound texture the way the present sampler does: linear
// filtering with clamp-to-edge addressing.
//
// nearest is set when the source and the destination hold the same number of
// texels. Every sample then lands on a texel centre, the four bilinear taps
// carry weights of one and zero, and the result is one exact fetch. Taking that
// fetch directly is not an approximation; it is the same number for a quarter of
// the reads. The present pass reads a full-resolution colour target into a
// full-resolution target, and it is the one pass every frame runs, so this is
// where the cost of the whole file sits.
//
// A blur tap steps off the texel grid, so the blur stage forces the filtered
// path even when the sizes match.
type postSampler struct {
	tex     *Texture
	nearest bool
}

func newPostSampler(tex *Texture, dst postTarget) postSampler {
	return postSampler{
		tex:     tex,
		nearest: tex != nil && tex.width == dst.w && tex.height == dst.h,
	}
}

// filtered returns a copy of the sampler with the fast path turned off.
func (s postSampler) filtered() postSampler {
	s.nearest = false
	return s
}

// at reads one colour. A missing texture reads black; read samplePostRGB for
// why that differs from sampleTextureRGB.
func (s postSampler) at(uv [2]float32) [3]float32 {
	if s.tex == nil {
		return [3]float32{}
	}
	if s.nearest {
		return postTexelRGB(s.tex, int(uv[0]*float32(s.tex.width)), int(uv[1]*float32(s.tex.height)))
	}
	return samplePostRGB(s.tex, uv)
}

// postBindTexture returns the texture bound at one binding index, or nil.
func postBindTexture(bg *BindGroup, binding int) *Texture {
	for _, entry := range bg.desc.Entries {
		if entry.Binding != binding {
			continue
		}
		if view, ok := entry.TextureView.(*TextureView); ok {
			return view.owner
		}
		return nil
	}
	return nil
}

// postBindVec4 returns the first sixteen bytes of the uniform buffer bound at
// one binding index, read as four floats. A missing or short buffer reads as
// four zeros, which every pass below treats as "the author set nothing".
func postBindVec4(bg *BindGroup, binding int) [4]float32 {
	return postBindVec4At(bg, binding, 0)
}

func postBindVec4At(bg *BindGroup, binding, offset int) [4]float32 {
	for _, entry := range bg.desc.Entries {
		if entry.Binding != binding {
			continue
		}
		buf, ok := entry.Buffer.(*Buffer)
		if !ok || buf == nil || len(buf.data) < offset+16 {
			return [4]float32{}
		}
		return readVec4At(buf.data, offset)
	}
	return [4]float32{}
}

// samplePostRGB reads one texture with bilinear filtering and clamp-to-edge
// addressing, which is what buildPresentSampler asks a real device for.
//
// A missing texture reads black. sampleTextureRGB returns white for a missing
// texture instead, because it serves material slots where an unbound map must
// not tint the surface. A missing bloom target must add nothing, so the two
// helpers cannot share a fallback.
//
// A pass whose source and destination are the same size lands every sample on a
// texel centre, so the four taps collapse to one exact fetch and no filtering
// error enters the frame.
func samplePostRGB(t *Texture, uv [2]float32) [3]float32 {
	if t == nil || t.width <= 0 || t.height <= 0 {
		return [3]float32{}
	}
	x := float32(uv[0]*float32(t.width)) - 0.5
	y := float32(uv[1]*float32(t.height)) - 0.5
	x0 := int(math.Floor(float64(x)))
	y0 := int(math.Floor(float64(y)))
	tx := x - float32(x0)
	ty := y - float32(y0)
	c00 := postTexelRGB(t, x0, y0)
	c10 := postTexelRGB(t, x0+1, y0)
	c01 := postTexelRGB(t, x0, y0+1)
	c11 := postTexelRGB(t, x0+1, y0+1)
	return [3]float32{
		mix(mix(c00[0], c10[0], tx), mix(c01[0], c11[0], tx), ty),
		mix(mix(c00[1], c10[1], tx), mix(c01[1], c11[1], tx), ty),
		mix(mix(c00[2], c10[2], tx), mix(c01[2], c11[2], tx), ty),
	}
}

// postTexelRGB fetches one texel with clamp-to-edge addressing.
//
// A half-float texture gives its stored value, which can be above one. Any other
// format reads the eight-bit mirror every non-depth texture carries, because that is
// the branch readTextureRGBA takes first for layer zero and a blur takes
// seventy-two of these reads per output texel. The fallback covers a texture
// with no mirror, so the two paths return the same value and only the cost
// differs. The golden suite proves that: it did not move when this read replaced
// the call.
func postTexelRGB(t *Texture, x, y int) [3]float32 {
	x = clampTextureIndex(x, t.width)
	y = clampTextureIndex(y, t.height)
	if t.format == gpu.FormatRGBA16Float {
		c := readTextureHalf(t, 0, x, y)
		return [3]float32{c[0], c[1], c[2]}
	}
	if off := (y*t.width + x) * 4; off+3 < len(t.rgba) {
		return [3]float32{
			float32(t.rgba[off+0]) / 255,
			float32(t.rgba[off+1]) / 255,
			float32(t.rgba[off+2]) / 255,
		}
	}
	col := readTextureRGBA(t, 0, x, y)
	return [3]float32{
		float32(col.R) / 255,
		float32(col.G) / 255,
		float32(col.B) / 255,
	}
}

// -----------------------------------------------------------------------
// Tone-map operators. These mirror composePresentWGSL in render/bundle/bloom.go
// and the browser copy WGSL_POST_TONEMAPPING_FRAGMENT.
// -----------------------------------------------------------------------

// acesFilmicToneMap is the Narkowicz fit of the ACES curve. All three copies of
// the engine carry the same five constants.
func acesFilmicToneMap(x [3]float32) [3]float32 {
	const (
		a = 2.51
		b = 0.03
		c = 2.43
		d = 0.59
		e = 0.14
	)
	var out [3]float32
	for i, v := range x {
		out[i] = clamp01f((v * (float32(a*v) + b)) / (float32(v*(float32(c*v)+d)) + e))
	}
	return out
}

// reinhardToneMap is x/(1+x) per channel.
func reinhardToneMap(x [3]float32) [3]float32 {
	var out [3]float32
	for i, v := range x {
		out[i] = v / (1 + v)
	}
	return out
}

// filmicToneMap is the Hejl and Burgess-Dawson curve. It bakes the sRGB
// transfer into the operator, so it is brighter and more contrasted than ACES
// at the same exposure.
func filmicToneMap(x [3]float32) [3]float32 {
	var out [3]float32
	for i, v := range x {
		c := v - 0.004
		if c < 0 {
			c = 0
		}
		out[i] = clamp01f((c * (float32(6.2*c) + 0.5)) / (float32(c*(float32(6.2*c)+1.7)) + 0.06))
	}
	return out
}

// applyToneMap selects one operator by mode and applies the exposure first.
//
// The mode numbers come from toneMapModeCode in render/bundle/bloom.go, which
// uses the browser table: 0 clamps, 1 is ACES, 2 is Reinhard, 3 is filmic.
// Anything else is ACES, which is what the default empty tone-map string means.
func applyToneMap(x [3]float32, mode, exposure float32) [3]float32 {
	if exposure < 0 {
		exposure = 0
	}
	exposed := [3]float32{
		maxF(float32(x[0]*exposure), 0),
		maxF(float32(x[1]*exposure), 0),
		maxF(float32(x[2]*exposure), 0),
	}
	switch int(mode) {
	case 0:
		return [3]float32{clamp01f(exposed[0]), clamp01f(exposed[1]), clamp01f(exposed[2])}
	case 2:
		return reinhardToneMap(exposed)
	case 3:
		return filmicToneMap(exposed)
	}
	return acesFilmicToneMap(exposed)
}

func minF(a, b float32) float32 {
	if a < b {
		return a
	}
	return b
}

func maxF(a, b float32) float32 {
	if a > b {
		return a
	}
	return b
}

// -----------------------------------------------------------------------
// Per-pass fragment stages.
// -----------------------------------------------------------------------

// newComposePresentFragment mirrors composePresentWGSL: sample the high dynamic
// range target, add the blurred bloom target scaled by the authored intensity,
// then tone map.
//
// Selena binds color at 0, bloom at 5, and the packed uniform block at 4.
// Its three vec4s hold bloom, tone mapping, and display options.
func newComposePresentFragment(bg *BindGroup, dst postTarget) postFragment {
	source := postBindTexture(bg, 0)
	if source == nil {
		return nil
	}
	src := newPostSampler(source, dst)
	// The bloom target is half resolution, so it always takes the filtered path.
	glowTex := postBindTexture(bg, 5)
	glow := newPostSampler(glowTex, dst)
	bloom := postBindVec4(bg, 4)
	present := postBindVec4At(bg, 4, 16)
	intensity := bloom[1]
	mode, exposure := present[0], present[1]
	encodeSRGB := postBindVec4At(bg, 4, 32)[0] > 0 && int(mode) != 3
	return func(uv [2]float32) [3]float32 {
		hdr := src.at(uv)
		if intensity != 0 && glowTex != nil {
			g := glow.at(uv)
			hdr[0] += float32(g[0] * intensity)
			hdr[1] += float32(g[1] * intensity)
			hdr[2] += float32(g[2] * intensity)
		}
		mapped := applyToneMap(hdr, mode, exposure)
		if encodeSRGB {
			for i, channel := range mapped {
				if channel <= 0.0031308 {
					mapped[i] = float32(channel * 12.92)
				} else {
					mapped[i] = float32(float64(1.055*det.Pow(float64(channel), 1.0/2.4)) - 0.055)
				}
			}
		}
		return mapped
	}
}

// newVignetteFragment mirrors vignetteWGSL in render/bundle/native_postfx.go.
// The falloff is a smoothstep on the distance from the centre of the frame,
// scaled by the authored intensity.
func newVignetteFragment(bg *BindGroup, dst postTarget) postFragment {
	source := postBindTexture(bg, 0)
	if source == nil {
		return nil
	}
	src := newPostSampler(source, dst)
	amount := maxF(postBindVec4(bg, 3)[0], 0)
	return func(uv [2]float32) [3]float32 {
		c := src.at(uv)
		dx := uv[0] - 0.5
		dy := uv[1] - 0.5
		dist := float32(math.Sqrt(float64(float32(dx*dx) + float32(dy*dy))))
		v := 1 - smoothstep(0.3, 0.7, float32(dist*amount))
		return [3]float32{float32(c[0] * v), float32(c[1] * v), float32(c[2] * v)}
	}
}

// newColorGradeFragment mirrors colorGradeWGSL in
// render/bundle/native_postfx.go: exposure, then contrast about mid grey, then
// saturation about Rec.709 luma. Only negative values and more than half floats hold
// are cut, because the grade runs before tone mapping.
func newColorGradeFragment(bg *BindGroup, dst postTarget) postFragment {
	source := postBindTexture(bg, 0)
	if source == nil {
		return nil
	}
	src := newPostSampler(source, dst)
	params := postBindVec4(bg, 3)
	exposure := maxF(params[0], 0)
	contrast := maxF(params[1], 0)
	saturation := maxF(params[2], 0)
	return func(uv [2]float32) [3]float32 {
		c := src.at(uv)
		for i := range c {
			c[i] = mix(0.5, float32(c[i]*exposure), contrast)
		}
		gray := rec709Luma(c)
		for i := range c {
			c[i] = maxF(mix(gray, c[i], saturation), 0)
		}
		return limitLight(c)
	}
}

// newBrightPassFragment mirrors brightPassWGSL in render/bundle/bloom.go.
//
// The threshold is a soft knee: subtract the authored threshold from the
// luminance, then scale the colour by t/(t+1). The browser WebGPU copy cut hard
// until 2026-07-27 and now carries the same knee, so all three copies agree.
// Both GPU renderers embed the same generated Selena pass; this CPU path
// follows it and is checked by the bloom pixel tests.
func newBrightPassFragment(bg *BindGroup, dst postTarget) postFragment {
	source := postBindTexture(bg, 0)
	if source == nil {
		return nil
	}
	// The source is full resolution and the target is half, so this pass takes
	// the filtered path and the filtering is the downsample.
	src := newPostSampler(source, dst)
	threshold := postBindVec4(bg, 4)[0]
	return func(uv [2]float32) [3]float32 {
		c := src.at(uv)
		lum := maxF(rec709Luma(c)-threshold, 0)
		soft := lum / (lum + 1)
		return [3]float32{float32(c[0] * soft), float32(c[1] * soft), float32(c[2] * soft)}
	}
}

// newBlurFragment mirrors blurWGSL in render/bundle/bloom.go. The axis comes
// from the bound step, so one function serves both blur passes.
func newBlurFragment(bg *BindGroup, dst postTarget) postFragment {
	source := postBindTexture(bg, 0)
	if source == nil {
		return nil
	}
	// Every read but the centre steps off the texel grid, so the nearest fast
	// path would drop the blur to a copy. Force the filtered path.
	src := newPostSampler(source, dst).filtered()
	params := postBindVec4(bg, 2)
	centreWeight := params[3]
	reads := blurReads(params)
	return func(uv [2]float32) [3]float32 {
		centre := src.at(uv)
		var sum [3]float32
		for i := range sum {
			sum[i] = float32(centre[i] * centreWeight)
		}
		for _, read := range reads {
			plus := src.at([2]float32{uv[0] + read.off[0], uv[1] + read.off[1]})
			minus := src.at([2]float32{uv[0] - read.off[0], uv[1] - read.off[1]})
			for i := range sum {
				sum[i] += float32((plus[i] + minus[i]) * read.weight)
			}
		}
		return sum
	}
}

// blurRead is one filtered read on each side of the pixel. It covers two
// neighbouring texels.
type blurRead struct {
	off    [2]float32
	weight float32
}

// blurReads turns the blur uniform (step in xy, spread in steps, scale of the
// weights) into the reads of blurWGSL, once per pass instead of once per pixel.
func blurReads(params [4]float32) []blurRead {
	sigma := float64(params[2])
	if !(sigma > 0) {
		return nil
	}
	reads := make([]blurRead, int(math.Ceil(float64(float32(params[2]*1.25)))))
	for i := range reads {
		near, far := float64(2*i+1), float64(2*i+2)
		a := det.Exp(-float64(near*near) / float64(2*float64(sigma*sigma)))
		b := det.Exp(-float64(far*far) / float64(2*float64(sigma*sigma)))
		at := float32(near + b/(a+b))
		reads[i] = blurRead{
			off:    [2]float32{float32(params[0] * at), float32(params[1] * at)},
			weight: float32(float64((a + b) * float64(params[3]))),
		}
	}
	return reads
}

// rec709Luma is the luminance weight vector both the bright pass and the colour
// grade use.
func rec709Luma(c [3]float32) float32 {
	return float32(0.2126*c[0]) + float32(0.7152*c[1]) + float32(0.0722*c[2])
}

// PostExecutor shades a fullscreen pixel in linear RGB. uv is the normalized
// pixel center with the origin at top left. sample reads the source texture
// at binding zero with linear filtering and clamp-to-edge addressing.
type PostExecutor func(uv [2]float32, sample func([2]float32) [3]float32) [3]float32

// RegisterPostExecutor installs a CPU implementation for a fullscreen pass.
// Use "bundle.postfx.custom:<name>" for an authored custom pass. Register
// between frames. A nil executor restores the normal behavior of the pass.
func (d *Device) RegisterPostExecutor(label string, exec PostExecutor) {
	if exec == nil {
		d.postExecutors.Delete(label)
		return
	}
	d.postExecutors.Store(label, exec)
}

// HasPostExecutor reports whether a fullscreen pass has a CPU implementation
// supplied by the caller.
func (d *Device) HasPostExecutor(label string) bool {
	_, ok := d.postExecutors.Load(label)
	return ok
}

func (r *RenderPassEncoder) postFragment(dst postTarget) (shade postFragment, custom bool) {
	label := r.desc.Label
	if r.device != nil && (isFullscreenCopyPass(label) || label == "bundle.bloom.bright" || label == "bundle.bloom.blurH" || label == "bundle.bloom.blurV") {
		if value, ok := r.device.postExecutors.Load(label); ok {
			exec := value.(PostExecutor)
			sample := newPostSampler(postBindTexture(r.bindGroup, 0), dst).filtered().at
			return func(uv [2]float32) [3]float32 {
				return exec(uv, sample)
			}, true
		}
	}
	return postFragmentFor(label, r.bindGroup, dst), false
}
