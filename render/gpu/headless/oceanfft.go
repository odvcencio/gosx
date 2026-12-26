package headless

import (
	"encoding/binary"
	"math"

	"m31labs.dev/gosx/det"
)

// The CPU copies of the kernels in render/bundle/oceanfft, which make the waves of a sea
// with a spectrum. Their buffers and textures hold numbers that only these kernels and
// drawOcean read, so they stay float32 in Buffer.lanes and Texture.waves.

const swellGravity = 9.81

// kernelBindings are the resources of one dispatch.
type kernelBindings struct {
	params   []byte
	lanes    [9][]float32 // of the buffer at each binding
	textures [9]*waveLevel
}

// waveLevel is one mip level of a square texture with four numbers in each texel.
type waveLevel struct {
	width  int
	texels []float32
}

func runOceanKernel(label string, group *BindGroup, workgroups int) {
	var b kernelBindings
	for _, entry := range group.desc.Entries {
		if entry.Binding >= len(b.lanes) {
			return
		}
		if view, ok := entry.TextureView.(*TextureView); ok && view != nil {
			b.textures[entry.Binding] = view.owner.waveLevel(view.desc.BaseMipLevel)
			continue
		}
		buffer, ok := entry.Buffer.(*Buffer)
		if !ok || buffer == nil {
			return
		}
		if label != "fft_rows" && label != "fft_cols" && entry.Binding == 0 {
			b.params = buffer.data[entry.Offset:]
			continue
		}
		if buffer.lanes == nil {
			buffer.lanes = make([]float32, buffer.size/4)
		}
		b.lanes[entry.Binding] = buffer.lanes
	}
	switch label {
	case "ocean_spectrum":
		b.spectrum()
	case "ocean_evolve":
		b.evolve()
	case "fft_rows":
		transform(b.lanes[0], workgroups, 1, workgroups)
	case "fft_cols":
		transform(b.lanes[0], workgroups, workgroups, 1)
	case "ocean_assemble":
		b.assemble()
	case "ocean_mip":
		b.shrink()
	case "ocean_foam":
		b.foam()
	}
}

func (t *Texture) waveLevel(level int) *waveLevel {
	if t.waves == nil {
		t.waves = make([]waveLevel, t.mipLevels)
		for i := range t.waves {
			width := max(1, t.width>>i)
			t.waves[i] = waveLevel{width: width, texels: make([]float32, width*width*4)}
		}
	}
	return &t.waves[level]
}

func (b *kernelBindings) float(at int) float64 { return float64(readFloat32(b.params, at)) }
func (b *kernelBindings) int(at int) int {
	return int(int32(binary.LittleEndian.Uint32(b.params[at:])))
}

// waveNumber is the index of a bin with its sign: the upper half runs backwards.
func waveNumber(i, n int) int {
	if i >= n/2 {
		return i - n
	}
	return i
}

func (b *kernelBindings) spectrum() {
	n, cascade, seed := b.int(0), uint32(b.int(4)), uint32(b.int(8))
	tile, low, high, loop := b.float(44), b.float(48), b.float(52), float32(b.float(56))
	h0, omega := b.lanes[1], b.lanes[2]
	dk := float32(6.283185307179586 / tile)
	first := float32(6.283185307179586) / loop
	inRows(n, n*n, func(start, step int) {
		for z := start; z < n; z += step {
			for x := range n {
				i, ix, iz := z*n+x, waveNumber(x, n), waveNumber(z, n)
				// The frequency is rounded down to a multiple, so it needs the precision of the shader.
				k := float32(dk * float32(math.Sqrt(float64(ix*ix+iz*iz))))
				omega[i] = float32(first * float32(math.Floor(float64(float32(math.Sqrt(float64(float32(swellGravity*k))))/first))))
				var bin [4]float32
				if x != n/2 && z != n/2 && (ix != 0 || iz != 0) && float64(k) >= low && float64(k) < high {
					re, im := b.wave(seed, cascade, ix, iz, float64(dk))
					againstRe, againstIm := b.wave(seed, cascade, -ix, -iz, float64(dk))
					bin = [4]float32{float32(re), float32(im), float32(againstRe), float32(-againstIm)}
				}
				copy(h0[4*i:], bin[:])
			}
		}
	})
}

// wave is the random amplitude of the wave with one pair of wave numbers.
func (b *kernelBindings) wave(seed, cascade uint32, ix, iz int, dk float64) (re, im float64) {
	var hash, first uint32
	for i, word := range [6]uint32{seed, cascade, uint32(int32(ix)), uint32(int32(iz)), 2654435769, 2246822519} {
		state := (hash^word)*747796405 + 2891336453
		state = ((state >> ((state >> 28) + 4)) ^ state) * 277803737
		hash = (state >> 22) ^ state
		if i == 4 {
			first = hash
		}
	}
	uniform := func(v uint32) float64 { return (float64(v/256) + 1) / 16777216 }
	radius := math.Sqrt(float64(-2 * det.Log(uniform(first))))
	sin, cos := det.Sincos(float64(6.283185307179586 * uniform(hash)))

	wind, fetch, gamma, spread, swell := b.float(16), float64(b.float(20)*1000), b.float(24), b.float(28), b.float(32)
	kx, kz := float64(dk*float64(ix)), float64(dk*float64(iz))
	k := math.Sqrt(float64(kx*kx) + float64(kz*kz))
	w := math.Sqrt(float64(swellGravity * k))
	peak := float64(22 * det.Pow(swellGravity*swellGravity/float64(wind*fetch), 1.0/3))
	alpha := float64(0.076 * det.Pow(float64(wind*wind)/float64(fetch*swellGravity), 0.22))
	density := 0.0
	for _, sea := range [2]struct{ weight, peak, alpha, gamma, spread, direction float64 }{
		{1 - swell, peak, alpha, gamma, spread, b.float(36)},
		{swell, float64(0.5 * peak), float64(alpha * 0.0625), 7, math.Min(float64(4*spread), 64), b.float(40)},
	} {
		if sea.weight <= 0 {
			continue
		}
		sigma, power := 0.07, 4.06
		if w > sea.peak {
			sigma, power = 0.09, -2.33
		}
		off := (w - sea.peak) / float64(sigma*sea.peak)
		energy := float64(sea.alpha * swellGravity * swellGravity / det.Pow(w, 5) *
			det.Exp(float64(-1.25*det.Pow(sea.peak/w, 4))) * det.Pow(sea.gamma, det.Exp(float64(-0.5*off*off))))
		s := float64(sea.spread * det.Pow(w/sea.peak, power))
		sinD, cosD := det.Sincos(sea.direction)
		along := (float64(kx*cosD) + float64(kz*sinD)) / k
		share := det.Exp(-1.2655121234846454 + logGamma(s+1) - logGamma(s+0.5))
		density += float64(sea.weight * energy * share * det.Pow(math.Max(float64(0.5*(1+along)), 1e-8), s) * swellGravity / float64(2*w*k))
	}
	size := float64(0.5 * math.Sqrt(density) * dk * radius)
	return float64(size * cos), float64(size * sin)
}

// logGamma is the logarithm of the gamma function, with Stirling's series after six steps.
func logGamma(x float64) float64 {
	y := x + 6
	inverse := 1 / y
	square := float64(inverse * inverse)
	series := float64(inverse * (1.0/12 - float64(square*(1.0/360-float64(square/1260)))))
	return float64((y-0.5)*det.Log(y)) - y + 0.9189385332046727 + series -
		det.Log(float64(x*(x+1)*(x+2)*(x+3)*(x+4)*(x+5)))
}

func (b *kernelBindings) evolve() {
	n, t, tile, loop := b.int(0), b.float(16), b.float(20), b.float(24)
	h0, omega, outA, outB := b.lanes[1], b.lanes[2], b.lanes[3], b.lanes[4]
	dk := 6.283185307179586 / tile
	inRows(n, n*n, func(start, step int) {
		for z := start; z < n; z += step {
			for x := range n {
				i := z*n + x
				a, c := outA[4*i:4*i+4], outB[4*i:4*i+4]
				bin := [4]float32(h0[4*i:])
				if bin == ([4]float32{}) {
					clear(a)
					clear(c)
					continue
				}
				kx, kz := float64(dk*float64(waveNumber(x, n))), float64(dk*float64(waveNumber(z, n)))
				inverse := 1 / math.Sqrt(float64(kx*kx)+float64(kz*kz))
				cycles := math.Floor(float64(float64(omega[i])*loop)/6.283185307179586 + 0.5)
				turns := float64(cycles*t) / loop
				sn, cs := det.Sincos(float64(6.283185307179586 * fraction(turns)))
				p, q, r, s := float64(bin[0]), float64(bin[1]), float64(bin[2]), float64(bin[3])
				hr := float64((p+r)*cs) + float64((q-s)*sn)
				hi := float64((q+s)*cs) + float64((r-p)*sn)
				ux, uz := float64(kx*inverse), float64(kz*inverse)
				xx, zz, xz := -float64(kx*ux), -float64(kz*uz), -float64(kx*uz)
				a[0], a[1] = float32(hr-float64(ux*hr)), float32(hi-float64(ux*hi))
				a[2], a[3] = float32(-float64(uz*hi)-float64(kx*hr)), float32(float64(uz*hr)-float64(kx*hi))
				c[0], c[1] = float32(-float64(kz*hi)-float64(xx*hi)), float32(float64(kz*hr)+float64(xx*hr))
				c[2], c[3] = float32(float64(zz*hr)-float64(xz*hi)), float32(float64(zz*hi)+float64(xz*hr))
			}
		}
	})
}

// transform is the inverse Fourier transform of n lines of n texels, for two complex
// numbers in each texel. next is the distance from one line to the next, along the one
// between texels of a line.
func transform(data []float32, n, along, next int) {
	twiddles := make([][2]float32, n/2)
	for i := range twiddles {
		sin, cos := det.Sincos(float64(6.283185307179586 * float64(i) / float64(n)))
		twiddles[i] = [2]float32{float32(cos), float32(sin)}
	}
	inRows(n, n*n, func(start, step int) {
		in, out := make([][4]float32, n), make([][4]float32, n)
		for line := start; line < n; line += step {
			empty := true
			for j := range in {
				in[j] = [4]float32(data[4*(line*next+j*along):])
				empty = empty && in[j] == [4]float32{}
			}
			if empty {
				continue
			}
			for s := 1; s < n; s *= 2 {
				for j := range n / 2 {
					p := j / s * s
					a, b, w := in[j], in[j+n/2], twiddles[p]
					var sum, turned [4]float32
					for l := range sum {
						sum[l] = a[l] + b[l]
						a[l] -= b[l]
					}
					for l := 0; l < 4; l += 2 {
						turned[l] = float32(a[l]*w[0]) - float32(a[l+1]*w[1])
						turned[l+1] = float32(a[l]*w[1]) + float32(a[l+1]*w[0])
					}
					out[j+p], out[j+p+s] = sum, turned
				}
				in, out = out, in
			}
			for j := range in {
				copy(data[4*(line*next+j*along):], in[j][:])
			}
		}
	})
}

func (b *kernelBindings) assemble() {
	lambda := readFloat32(b.params, 16)
	fieldA, fieldB, displacement, slope := b.lanes[1], b.lanes[2], b.textures[3], b.textures[4]
	for i := 0; i < len(displacement.texels); i += 4 {
		a, c := fieldA[i:i+4], fieldB[i:i+4]
		copy(displacement.texels[i:], []float32{float32(lambda * a[1]), a[0], float32(lambda * a[2]), float32(lambda * c[3])})
		copy(slope.texels[i:], []float32{a[3], c[0], float32(lambda * c[1]), float32(lambda * c[2])})
	}
}

func (b *kernelBindings) shrink() {
	from, to := b.textures[1], b.textures[2]
	inRows(to.width, to.width*to.width, func(start, step int) {
		for y := start; y < to.width; y += step {
			for x := range to.width {
				at := 4 * (2*y*from.width + 2*x)
				below := at + 4*from.width
				for l := range 4 {
					sum := from.texels[at+l] + from.texels[at+4+l] + from.texels[below+l] + from.texels[below+4+l]
					to.texels[4*(y*to.width+x)+l] = float32(sum * 0.25)
				}
			}
		}
	})
}

// foam fades the foam of the last frame and adds what the waves make where they fold.
func (b *kernelBindings) foam() {
	width, origin, shift := b.int(0), [2]int{b.int(16), b.int(20)}, [2]int{b.int(24), b.int(28)}
	threshold, gain, lambda, cell := readFloat32(b.params, 40), readFloat32(b.params, 44), readFloat32(b.params, 48), b.float(52)
	keep := float32(det.Exp(-b.float(32) / b.float(36)))
	before, after, texture := b.lanes[1], b.lanes[6], b.textures[7]
	entered := func(at, shift int) bool { return at >= width-shift || at < -shift }

	// between is where a cell lies between two texels of a cascade.
	type between struct {
		low, high int
		share     float32
	}
	var fields [4][]float32
	var sizes [4]int
	var places [2][4][]between
	for c := range fields {
		fields[c], sizes[c] = b.lanes[2+c], b.int(64+4*c)
		tile := b.float(80 + 4*c)
		for axis := range places {
			offset := b.float(96 + 16*axis + 4*c)
			places[axis][c] = make([]between, width)
			for i := range width {
				at := float64(fraction((offset+float64((float64(i)+0.5)*cell))/tile) * float64(sizes[c]))
				low := min(int(at), sizes[c]-1)
				places[axis][c][i] = between{low, (low + 1) % sizes[c], float32(at - float64(low))}
			}
		}
	}
	inRows(width, width*width, func(start, step int) {
		for row := start; row < width; row += step {
			z := ((row-origin[1])%width + width) % width
			for column := range width {
				x := ((column-origin[0])%width + width) % width
				var stretch [3]float32 // along x, along z and across
				for c, field := range &fields {
					px, pz, n := &places[0][c][x], &places[1][c][z], sizes[c]
					near, far := field[4*pz.low*n:4*(pz.low+1)*n], field[4*pz.high*n:4*(pz.high+1)*n]
					for l := range stretch {
						a := near[4*px.low+1+l]
						a += float32(px.share * (near[4*px.high+1+l] - a))
						d := far[4*px.low+1+l]
						d += float32(px.share * (far[4*px.high+1+l] - d))
						stretch[l] += a + float32(pz.share*(d-a))
					}
				}
				across := float32(lambda * stretch[2])
				jacobian := float32((1+float32(lambda*stretch[0]))*(1+float32(lambda*stretch[1]))) - float32(across*across)
				i := row*width + column
				kept := float32(before[i] * keep)
				if entered(x, shift[0]) || entered(z, shift[1]) {
					kept = 0
				}
				kept = min(kept+min(max(float32((threshold-jacobian)*gain), 0), 1), 1)
				after[i] = kept
				copy(texture.texels[4*i:], []float32{kept, jacobian, 0, 1})
			}
		}
	})
}

// seaWaves is what the surface of a sea with a spectrum reads, group 1 of
// render/bundle/oceanfft/surface.wgsl.
type seaWaves struct {
	cascades [4]seaCascade
	foam     []waveLevel
	// tile and low waves of the foam, its threshold, gain and reach
	foamScale, choppiness, threshold, gain float64
	height                                 float64
	drift                                  [2]float64
	reach                                  float64
}

type seaCascade struct {
	tile, wave, size    float64
	offset              [2]float64
	displacement, slope []waveLevel
}

func seaWavesOf(group *BindGroup) *seaWaves {
	if group == nil {
		return nil
	}
	var s seaWaves
	for _, entry := range group.desc.Entries {
		if view, ok := entry.TextureView.(*TextureView); ok && view != nil {
			switch view.owner.waveLevel(0); {
			case entry.Binding < 6:
				s.cascades[entry.Binding-2].displacement = view.owner.waves
			case entry.Binding < 10:
				s.cascades[entry.Binding-6].slope = view.owner.waves
			case entry.Binding == 10:
				s.foam = view.owner.waves
			}
			continue
		}
		if buffer, ok := entry.Buffer.(*Buffer); ok && buffer != nil && entry.Binding == 0 && len(buffer.data) >= 208 {
			number := func(at int) float64 { return float64(readFloat32(buffer.data, 4*at)) }
			for i := range s.cascades {
				c := &s.cascades[i]
				c.tile, c.wave, c.size = number(4*i), number(4*i+1), number(4*i+2)
				c.offset = [2]float64{number(24 + 4*i), number(25 + 4*i)}
			}
			s.foamScale, s.choppiness, s.threshold, s.gain = number(16), number(17), number(18), number(19)
			s.height, s.drift, s.reach = number(20), [2]float64{number(21), number(22)}, number(23)
		}
	}
	if s.foam == nil || s.cascades[0].tile == 0 || s.cascades[3].displacement == nil || s.cascades[3].slope == nil {
		return nil
	}
	return &s
}

// sampleWaves reads a texture that repeats, with linear filters between texels and levels.
func sampleWaves(levels []waveLevel, u, v, lod float64) (out [4]float64) {
	lod = math.Max(0, math.Min(lod, float64(len(levels)-1)))
	low := int(lod)
	share := lod - float64(low)
	out = levels[low].at(u, v)
	if share > 0 {
		for i, far := range levels[low+1].at(u, v) {
			out[i] += float64(share * (far - out[i]))
		}
	}
	return out
}

func (l *waveLevel) at(u, v float64) (out [4]float64) {
	x, y := float64(fraction(u)*float64(l.width))-0.5, float64(fraction(v)*float64(l.width))-0.5
	left, top := math.Floor(x), math.Floor(y)
	sx, sy := x-left, y-top
	x0, y0 := (int(left)+l.width)%l.width, (int(top)+l.width)%l.width
	x1, y1 := (x0+1)%l.width, (y0+1)%l.width
	a, b := l.texels[4*(y0*l.width+x0):], l.texels[4*(y0*l.width+x1):]
	c, d := l.texels[4*(y1*l.width+x0):], l.texels[4*(y1*l.width+x1):]
	for i := range out {
		upper := float64(a[i]) + float64(sx*float64(b[i]-a[i]))
		lower := float64(c[i]) + float64(sx*float64(d[i]-c[i]))
		out[i] = upper + float64(sy*(lower-upper))
	}
	return out
}

// lift moves a corner of the grid. spacing is the distance to the next corners.
func (s *seaWaves) lift(world *[3]float64, depth, spacing float64) {
	x, z := world[0], world[2]
	for i := range s.cascades {
		c := &s.cascades[i]
		lod := det.Log2(float64(math.Max(spacing, 1e-3)*c.size) / c.tile)
		move := sampleWaves(c.displacement, (x-c.offset[0])/c.tile, (z-c.offset[1])/c.tile, lod)
		shoal := smoothstep64(0, 1.2, float64(depth*c.wave))
		for axis := range world {
			world[axis] += float64(move[axis] * shoal)
		}
	}
}

// textureLevel is the mip level for a step to the pixel beside and to the one below, in
// texels.
func textureLevel(side, below [2]float64) float64 {
	return float64(0.5 * det.Log2(math.Max(1e-30, math.Max(
		float64(side[0]*side[0])+float64(side[1]*side[1]), float64(below[0]*below[0])+float64(below[1]*below[1])))))
}

// steps are the ways at rest from a pixel to the ones beside and below, in metres.
type steps struct{ side, below [2]float64 }

func stepsTo(at, side, below seaPoint) steps {
	return steps{
		[2]float64{side.rest[0] - at.rest[0], side.rest[1] - at.rest[1]},
		[2]float64{below.rest[0] - at.rest[0], below.rest[1] - at.rest[1]},
	}
}

func (s steps) level(texelsPerMetre float64) float64 {
	for i := range 2 {
		s.side[i] = float64(s.side[i] * texelsPerMetre)
		s.below[i] = float64(s.below[i] * texelsPerMetre)
	}
	return textureLevel(s.side, s.below)
}

// slopes adds up the cascades: the slope along x and z, and how much the water stretches
// along x, along z and across.
func (s *seaWaves) slopes(at seaPoint, dist float64, to steps) (sum [5]float64) {
	for i := range s.cascades {
		c := &s.cascades[i]
		share := smoothstep64(0, 1.2, float64(at.still*c.wave))
		if i < 3 {
			share = float64(share * (1 - smoothstep64(float64(0.5*c.tile), float64(1.5*c.tile), dist)))
		}
		if share <= 0 {
			continue
		}
		u, v, lod := (at.rest[0]-c.offset[0])/c.tile, (at.rest[1]-c.offset[1])/c.tile, to.level(c.size/c.tile)
		for j, value := range sampleWaves(c.slope, u, v, lod) {
			sum[j] += float64(value * share)
		}
		sum[4] += float64(sampleWaves(c.displacement, u, v, lod)[3] * share)
	}
	return sum
}

// waveNormal is the normal of the water with these slopes.
func waveNormal(s [5]float64) [3]float64 {
	jacobian := float64((1+s[2])*(1+s[3])) - float64(s[4]*s[4])
	return unit64([3]float64{
		float64(s[1]*s[4]) - float64((1+s[3])*s[0]), math.Max(jacobian, 0.1), float64(s[4]*s[0]) - float64(s[1]*(1+s[2])),
	})
}

// whitecaps is the foam of the waves: near the camera what the simulation keeps, farther
// away what the waves of this moment make.
func (s *seaWaves) whitecaps(at seaPoint, eye [3]float64, slopes [5]float64, to steps, lace, patches float64) float64 {
	kept := sampleWaves(s.foam, float64((at.rest[0]-s.drift[0])*s.foamScale), float64((at.rest[1]-s.drift[1])*s.foamScale),
		to.level(float64(s.foamScale*float64(s.foam[0].width))))[0]
	dx, dz := at.world[0]-eye[0], at.world[2]-eye[2]
	near := 1 - smoothstep64(float64(0.7*s.reach), s.reach, math.Sqrt(float64(dx*dx)+float64(dz*dz)))
	across := float64(s.choppiness * slopes[4])
	jacobian := float64((1+float64(s.choppiness*slopes[2]))*(1+float64(s.choppiness*slopes[3]))) - float64(across*across)
	fresh := float64(math.Max(0, math.Min(1, float64((s.threshold-jacobian)*s.gain))) * lace * patches)
	lasting := float64(smoothstep64(0.04, 0.6, kept) * (0.55 + float64(0.45*lace)))
	foam := float64(fresh*(1-near)) + float64(lasting*near)
	return float64(foam * (0.72 + float64(0.28*smoothstep64(0.15, 0.75, jacobian))) * (0.82 + float64(0.18*lace)))
}
