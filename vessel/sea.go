package vessel

import (
	"sync"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/oceanspec"
)

// WaveField reports the water surface height at a world position and time.
// Height is in metres, x and z are world metres, t is simulation seconds.
// A WaveField used in a deterministic simulation must itself be deterministic.
type WaveField interface {
	Height(x, z, t float64) float64
}

// WaveFunc adapts a function to a [WaveField]. It lets a game wrap another
// ocean query, for example the vertical component of scene.OceanQuery. A wrapper
// is only as pinned across platforms as the function it wraps: this package's
// traces pin the bits of [Sea], while the scene.OceanQuery fixtures compare to
// 1e-7 m.
type WaveFunc func(x, z, t float64) float64

// Height implements [WaveField].
func (f WaveFunc) Height(x, z, t float64) float64 { return f(x, z, t) }

// The wave table mirrors scene/ocean_waves.json, which the Scene3D ocean and
// scene.OceanQuery use.
var (
	seaRatio  = [6]float64{1, 0.73, 0.53, 0.39, 0.28, 0.21}
	seaAngle  = [6]float64{0, 0.38, -0.46, 0.83, -0.95, 1.4}
	seaWeight = [6]float64{1, 0.62, 0.42, 0.28, 0.19, 0.13}
)

const (
	seaGravity   = 9.81
	seaPhaseStep = 0.6180339887
	twoPi        = 6.283185307179586
	pi           = 3.141592653589793
)

// SeaConfig mirrors the wave fields of scene.Ocean. A zero field takes the
// same default as the ocean: WaveHeight 0.8, WaveLength 18, Speed 1.
type SeaConfig struct {
	Level         float64 // mean water height
	WaveHeight    float64 // significant wave height scale, metres
	WaveLength    float64 // longest component wavelength, metres
	WindDirection float64 // degrees, as in scene.Ocean
	Speed         float64 // time scale
	Components    int     // 1..6; 0 means 6

	// Swell, when it is not empty, replaces the six-wave table: the sea is the
	// sum of these plane waves (the swell waves of scene.Ocean.Spectrum, from
	// scene.OceanSwellWaves or the normalized Ocean.SwellWaves, which are the same
	// waves bit for bit). WaveHeight, WaveLength, WindDirection, Speed and
	// Components are then ignored, as they are for a spectral Ocean, and time runs
	// at 1x. NewSea copies the slice.
	//
	// The waves belong to the water frame. When the scene's Presentation sets a
	// drift or a TimeScale, the rendered water is this field at the world position
	// minus the integrated drift and at presentation time times the scale; Sea
	// applies neither, so pass Height the water-frame position and wave time if
	// the ship should ride the rendered waves.
	Swell []SwellWave
}

type seaWave struct{ wx, wz, k, omega, amp, phase float64 }

// SwellWave is one plane wave of a spectral sea: the surface rises by
// Amplitude*cos(K*(DirX*x + DirZ*z) - Omega*t + Phase) metres. It has the
// fields of scene.OceanWave, so a game converts with vessel.SwellWave(w).
type SwellWave struct {
	DirX, DirZ, K, Omega, Amplitude, Phase float64
}

// Sea is a deterministic sum of sinusoids built from the Scene3D ocean wave
// table, or from the swell waves of a spectral ocean. It models vertical motion
// only, without the ocean's horizontal Gerstner displacement. Built from the
// Scene3D wave table it differs from the rendered surface by a small fraction of
// the wave height. Built from the swell waves of a spectral ocean (24 strongest
// bins) it follows only part of the drawn sea: measured against the full
// spectrum, the heave over a hull-sized footprint is wrong by 57% (storm) to 93%
// (calm) of its signal, and the slope at a point by 97% to 99%.
type Sea struct {
	level       float64
	waves       [6]seaWave
	count       int
	swell       []SwellWave
	sparseWaves []oceanspec.Wave
	spectral    *spectralSea
}

// NewSpectralSea builds an opt-in full-spectrum [Sea] from every bin of the
// supplied cascades. Unlike [NewSea], it does not change the default wave model
// or use the strongest-wave approximation. The input parameters and cascade
// order must match the reference ocean; the cascade index also keys the bins.
//
// Height and Surface update a cached 512x512 spatial grid when t changes, then
// use bilinear sampling. A single frame update is shared by all queries at that
// time. The Sea is safe for concurrent queries, but changing t causes the next
// query to rebuild the cache while holding its internal lock.
func NewSpectralSea(level float64, p oceanspec.Params, cascades []oceanspec.Cascade) *Sea {
	sp := &spectralSea{size: spectralGridSize, roots: make([]complex128, spectralGridSize), scratch: make([]complex128, spectralGridSize),
		workspace: make([]complex128, spectralGridSize*spectralGridSize)}
	for i := range sp.roots {
		angle := 2 * 3.141592653589793 * float64(i) / spectralGridSize
		sp.roots[i] = complex(det.Cos(angle), det.Sin(angle))
	}
	sp.cascades = make([]spectralCascade, len(cascades))
	for ci, c := range cascades {
		waves := oceanspec.Bins(p, c, ci)
		sp.waves = append(sp.waves, waves...)
		sp.cascades[ci] = spectralCascade{tile: c.Size, waves: waves,
			height: make([]float64, spectralGridSize*spectralGridSize),
			slopeX: make([]float64, spectralGridSize*spectralGridSize),
			slopeZ: make([]float64, spectralGridSize*spectralGridSize)}
	}
	return &Sea{level: level, spectral: sp}
}

// Surface returns height and its x/z slopes (dh/dx and dh/dz) in the water
// frame. For a full-spectrum Sea, all bins are represented on the cached grid;
// ordinary Sea values retain their original analytic wave evaluation.
func (s *Sea) Surface(x, z, t float64) (height, slopeX, slopeZ float64) {
	if s.spectral != nil {
		return s.spectral.sample(s.level, x, z, t)
	}
	height = s.level
	for i := range s.swell {
		w := &s.swell[i]
		arg := float64(w.K*(float64(w.DirX*x)+float64(w.DirZ*z))) - float64(w.Omega*t) + w.Phase
		sn, cs := det.Sin(arg), det.Cos(arg)
		height += float64(w.Amplitude * cs)
		slopeX -= float64(w.Amplitude * w.K * w.DirX * sn)
		slopeZ -= float64(w.Amplitude * w.K * w.DirZ * sn)
	}
	for i := 0; i < s.count; i++ {
		w := &s.waves[i]
		arg := float64(w.k*(float64(w.wx*x)+float64(w.wz*z))) - float64(w.omega*t) + w.phase
		sn, cs := det.Sin(arg), det.Cos(arg)
		height += float64(w.amp * sn)
		slopeX += float64(w.amp * w.k * w.wx * cs)
		slopeZ += float64(w.amp * w.k * w.wz * cs)
	}
	return height, slopeX, slopeZ
}

// SampleSparse evaluates a batch of water-frame points directly from the sea's
// wave components. Unlike Height and Surface on a spectral sea, it does not
// build or refresh the 512x512 FFT grids. The returned height includes the sea
// level; slopes are dh/dx and dh/dz, and velocity is dh/dt in metres/second.
// The sea's immutable wave data makes sparse queries safe to call concurrently.
func (s *Sea) SampleSparse(points []oceanspec.Point, t float64) []oceanspec.Sample {
	out := make([]oceanspec.Sample, len(points))
	s.SampleSparseInto(points, t, out)
	return out
}

// SampleSparseInto evaluates a batch directly from immutable wave components.
// dst must be at least as long as points. This is useful for per-frame callers
// that want to reuse result storage; it never builds or reads the spectral grid.
func (s *Sea) SampleSparseInto(points []oceanspec.Point, t float64, dst []oceanspec.Sample) {
	if len(dst) < len(points) {
		panic("vessel: short sparse sample destination")
	}
	var waves []oceanspec.Wave
	if s.spectral != nil {
		waves = s.spectral.waves
	} else {
		waves = s.sparseWaves
	}
	oceanspec.SampleSparseInto(waves, points, t, dst)
	for i := range points {
		dst[i].Height = float64(dst[i].Height + s.level)
	}
}

// QuerySparse is an alias for [Sea.SampleSparse], for callers that think of
// the batched operation as a query rather than a sample.
func (s *Sea) QuerySparse(points []oceanspec.Point, t float64) []oceanspec.Sample {
	return s.SampleSparse(points, t)
}

// NewSea builds a [Sea] from c.
func NewSea(c SeaConfig) *Sea {
	if len(c.Swell) > 0 {
		swell := append([]SwellWave(nil), c.Swell...)
		waves := make([]oceanspec.Wave, len(swell))
		for i, w := range swell {
			waves[i] = oceanspec.Wave{DirX: w.DirX, DirZ: w.DirZ, K: w.K, Omega: w.Omega, Amplitude: w.Amplitude, Phase: w.Phase}
		}
		return &Sea{level: c.Level, swell: swell, sparseWaves: waves}
	}
	h, l, sp := c.WaveHeight, c.WaveLength, c.Speed
	if h == 0 {
		h = 0.8
	}
	if l == 0 {
		l = 18
	}
	if sp == 0 {
		sp = 1
	}
	n := c.Components
	if n <= 0 || n > 6 {
		n = 6
	}
	s := &Sea{level: c.Level, count: n, sparseWaves: make([]oceanspec.Wave, n)}
	var weights float64
	for i := 0; i < n; i++ {
		weights += float64(seaWeight[i] * seaWeight[i])
	}
	wind := float64(c.WindDirection*pi) / 180
	for i := 0; i < n; i++ {
		angle := wind + seaAngle[i]
		k := twoPi / float64(l*seaRatio[i])
		phase := det.Mod(float64(float64(i)*seaPhaseStep), 1)
		s.waves[i] = seaWave{
			wx: det.Sin(angle), wz: det.Cos(angle), k: k,
			omega: float64(det.Sqrt(float64(seaGravity*k)) * sp),
			amp:   float64(seaWeight[i]*h) / det.Sqrt(float64(8*weights)),
			phase: float64(phase * twoPi),
		}
		w := s.waves[i]
		// The table-based sea uses sine while sparse spectral components use cosine.
		s.sparseWaves[i] = oceanspec.Wave{DirX: w.wx, DirZ: w.wz, K: w.k, Omega: w.omega,
			Amplitude: w.amp, Phase: float64(w.phase - 1.5707963267948966)}
	}
	return s
}

// Height implements [WaveField].
func (s *Sea) Height(x, z, t float64) float64 {
	if s.spectral != nil {
		height, _, _ := s.spectral.sample(s.level, x, z, t)
		return height
	}
	y := s.level
	for i := range s.swell {
		w := &s.swell[i]
		arg := float64(w.K*(float64(w.DirX*x)+float64(w.DirZ*z))) - float64(w.Omega*t) + w.Phase
		y += float64(w.Amplitude * det.Cos(arg))
	}
	for i := 0; i < s.count; i++ {
		w := &s.waves[i]
		arg := float64(w.k*(float64(w.wx*x)+float64(w.wz*z))) - float64(w.omega*t) + w.phase
		y += float64(w.amp * det.Sin(arg))
	}
	return y
}

const spectralGridSize = 512

type spectralCascade struct {
	tile                   float64
	waves                  []oceanspec.Wave
	height, slopeX, slopeZ []float64
}

type spectralSea struct {
	mu        sync.Mutex
	size      int
	roots     []complex128
	scratch   []complex128
	workspace []complex128
	cascades  []spectralCascade
	waves     []oceanspec.Wave
	cached    bool
	cachedT   float64
}

// sample updates the precomputed grids once per distinct time, then reads the
// requested point. The lock also prevents readers seeing a partially updated
// frame when a simulation queries one Sea from multiple goroutines.
func (s *spectralSea) sample(level, x, z, t float64) (height, slopeX, slopeZ float64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.cached || s.cachedT != t {
		s.update(t)
		s.cached, s.cachedT = true, t
	}
	height = level
	for i := range s.cascades {
		c := &s.cascades[i]
		height += sampleSpectralGrid(c.height, s.size, c.tile, x, z)
		slopeX += sampleSpectralGrid(c.slopeX, s.size, c.tile, x, z)
		slopeZ += sampleSpectralGrid(c.slopeZ, s.size, c.tile, x, z)
	}
	return height, slopeX, slopeZ
}

func sampleSpectralGrid(grid []float64, size int, tile, x, z float64) float64 {
	// Modulo in metres gives accurate wrapping for negative water-frame coords
	// without converting arbitrarily large world positions to an integer index.
	x = det.Mod(x, tile)
	z = det.Mod(z, tile)
	if x < 0 {
		x += tile
	}
	if z < 0 {
		z += tile
	}
	gx, gz := x*float64(size)/tile, z*float64(size)/tile
	x0, z0 := int(det.Floor(gx)), int(det.Floor(gz))
	fx, fz := gx-float64(x0), gz-float64(z0)
	x1, z1 := (x0+1)%size, (z0+1)%size
	row0, row1 := z0*size, z1*size
	a := float64(grid[row0+x0]*(1-fx)) + float64(grid[row0+x1]*fx)
	b := float64(grid[row1+x0]*(1-fx)) + float64(grid[row1+x1]*fx)
	return float64(a*(1-fz)) + float64(b*fz)
}

func (s *spectralSea) update(t float64) {
	n := s.size
	for ci := range s.cascades {
		c := &s.cascades[ci]
		for field := 0; field < 3; field++ {
			clear(s.workspace)
			for _, w := range c.waves {
				angle := w.Phase - float64(w.Omega*t)
				halfAmp := float64(0.5 * w.Amplitude)
				r, im := float64(halfAmp*det.Cos(angle)), float64(halfAmp*det.Sin(angle))
				k := 1.0
				if field == 1 {
					k = float64(w.K * w.DirX)
				} else if field == 2 {
					k = float64(w.K * w.DirZ)
				}
				// Multiplication by i*k forms the analytic spatial derivative.
				if field != 0 {
					r, im = -float64(im*k), float64(r*k)
				}
				x, z := spectralIndex(w.IX, n), spectralIndex(w.IZ, n)
				negX, negZ := spectralIndex(-w.IX, n), spectralIndex(-w.IZ, n)
				idx, negIdx := z*n+x, negZ*n+negX
				s.workspace[idx] += complex(r, im)
				s.workspace[negIdx] += complex(r, -im)
			}
			inverseFFT2(s.workspace, n, s.roots, s.scratch)
			var dst []float64
			switch field {
			case 0:
				dst = c.height
			case 1:
				dst = c.slopeX
			case 2:
				dst = c.slopeZ
			}
			for i, value := range s.workspace {
				dst[i] = real(value)
			}
		}
	}
}

func spectralIndex(index, size int) int {
	index %= size
	if index < 0 {
		index += size
	}
	return index
}

// inverseFFT2 is an unnormalized, in-place 2D inverse transform. The spectra
// contain A/2 coefficients, so the unnormalized transform evaluates the cosine
// sum directly without a scale or a per-frame allocation.
func inverseFFT2(data []complex128, size int, roots, scratch []complex128) {
	for z := 0; z < size; z++ {
		fftInverse(data[z*size:(z+1)*size], roots)
	}
	for x := 0; x < size; x++ {
		for z := 0; z < size; z++ {
			scratch[z] = data[z*size+x]
		}
		fftInverse(scratch, roots)
		for z := 0; z < size; z++ {
			data[z*size+x] = scratch[z]
		}
	}
}

func fftInverse(data, roots []complex128) {
	n := len(data)
	for i, j := 1, 0; i < n; i++ {
		bit := n >> 1
		for j&bit != 0 {
			j ^= bit
			bit >>= 1
		}
		j ^= bit
		if i < j {
			data[i], data[j] = data[j], data[i]
		}
	}
	for length := 2; length <= n; length <<= 1 {
		half, step := length>>1, n/length
		for base := 0; base < n; base += length {
			for j := 0; j < half; j++ {
				u := data[base+j]
				a, b := data[base+j+half], roots[j*step]
				vr := float64(real(a)*real(b)) - float64(imag(a)*imag(b))
				vi := float64(real(a)*imag(b)) + float64(imag(a)*real(b))
				v := complex(vr, vi)
				data[base+j], data[base+j+half] = u+v, u-v
			}
		}
	}
}
