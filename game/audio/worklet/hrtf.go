package worklet

import (
	"math"
	"sync/atomic"
)

const (
	// QuantumFrames is the fixed WebAudio render quantum size (128 samples,
	// ~2.67 ms at 48 kHz).
	QuantumFrames = 128

	// DefaultSampleRate is the default DSP sample rate in Hz.
	DefaultSampleRate = 48000.0

	// MaxITDDelaySamples is the power-of-two capacity of each ear's fractional
	// ITD delay buffer. 128 samples covers >1.3 ms even at 96 kHz.
	MaxITDDelaySamples = 128

	// DefaultSPSCCapacity is the power-of-two sample capacity of SPSCRing and
	// StereoSPSCRing (32 WebAudio quanta = 4096 samples = ~85.3 ms at 48 kHz).
	DefaultSPSCCapacity = 4096

	// MaxBinauralVoices is the fixed voice pool size in BinauralMixer.
	MaxBinauralVoices = 32

	// PCABasisCount is the number of cascaded directional IIR stages per ear.
	PCABasisCount = 4

	// SpeedOfSoundMPS is the standard acoustic speed of sound in air at 20 C.
	SpeedOfSoundMPS = 343.0

	// DefaultHeadRadiusMeters is the spherical head radius used in the
	// Woodworth ITD model.
	DefaultHeadRadiusMeters = 0.0875

	denormalFloor = 1e-24
)

func clampFloat64(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func flushDenormal(v float64) float64 {
	if v > -denormalFloor && v < denormalFloor {
		return 0
	}
	return v
}

// Biquad is a zero-allocation Direct Form II Transposed second-order IIR filter
// with float64 coefficients/state and float32 audio sample processing.
type Biquad struct {
	b0, b1, b2 float64
	a1, a2     float64
	z1, z2     float64
}

// Reset zeroes internal delay memory without altering filter coefficients.
func (b *Biquad) Reset() {
	b.z1 = 0
	b.z2 = 0
}

// SetIdentity configures the biquad as a unity-gain pass-through.
func (b *Biquad) SetIdentity() {
	b.b0 = 1
	b.b1 = 0
	b.b2 = 0
	b.a1 = 0
	b.a2 = 0
}

// SetLowpass configures a 2nd-order Butterworth/RBJ low-pass filter.
func (b *Biquad) SetLowpass(sampleRate, freqHz, q float64) {
	if sampleRate <= 0 {
		sampleRate = DefaultSampleRate
	}
	nyquist := sampleRate * 0.495
	freqHz = clampFloat64(freqHz, 10.0, nyquist)
	if q <= 0 {
		q = 0.7071067811865476
	}
	w0 := 2.0 * math.Pi * freqHz / sampleRate
	cosW0 := math.Cos(w0)
	alpha := math.Sin(w0) / (2.0 * q)
	invA0 := 1.0 / (1.0 + alpha)

	b.b0 = ((1.0 - cosW0) * 0.5) * invA0
	b.b1 = (1.0 - cosW0) * invA0
	b.b2 = b.b0
	b.a1 = (-2.0 * cosW0) * invA0
	b.a2 = (1.0 - alpha) * invA0
}

// SetHighShelf configures a 2nd-order shelving filter above freqHz.
func (b *Biquad) SetHighShelf(sampleRate, freqHz, slope, gainDB float64) {
	if sampleRate <= 0 {
		sampleRate = DefaultSampleRate
	}
	if math.Abs(gainDB) < 1e-4 {
		b.SetIdentity()
		return
	}
	nyquist := sampleRate * 0.495
	freqHz = clampFloat64(freqHz, 20.0, nyquist)
	if slope <= 0 {
		slope = 0.7071067811865476
	}
	A := math.Pow(10.0, gainDB/40.0)
	w0 := 2.0 * math.Pi * freqHz / sampleRate
	cosW0 := math.Cos(w0)
	sinW0 := math.Sin(w0)
	alpha := (sinW0 * 0.5) * math.Sqrt((A+1.0/A)*(1.0/slope-1.0)+2.0)
	twoSqrtAAlpha := 2.0 * math.Sqrt(A) * alpha

	a0 := (A + 1.0) - (A-1.0)*cosW0 + twoSqrtAAlpha
	invA0 := 1.0 / a0

	b.b0 = (A * ((A + 1.0) + (A-1.0)*cosW0 + twoSqrtAAlpha)) * invA0
	b.b1 = (-2.0 * A * ((A - 1.0) + (A+1.0)*cosW0)) * invA0
	b.b2 = (A * ((A + 1.0) + (A-1.0)*cosW0 - twoSqrtAAlpha)) * invA0
	b.a1 = (2.0 * ((A - 1.0) - (A+1.0)*cosW0)) * invA0
	b.a2 = ((A + 1.0) - (A-1.0)*cosW0 - twoSqrtAAlpha) * invA0
}

// SetPeaking configures a 2nd-order peaking EQ filter centered at freqHz.
func (b *Biquad) SetPeaking(sampleRate, freqHz, q, gainDB float64) {
	if sampleRate <= 0 {
		sampleRate = DefaultSampleRate
	}
	if math.Abs(gainDB) < 1e-4 {
		b.SetIdentity()
		return
	}
	nyquist := sampleRate * 0.495
	freqHz = clampFloat64(freqHz, 20.0, nyquist)
	if q <= 0 {
		q = 1.0
	}
	A := math.Pow(10.0, gainDB/40.0)
	w0 := 2.0 * math.Pi * freqHz / sampleRate
	cosW0 := math.Cos(w0)
	alpha := math.Sin(w0) / (2.0 * q)
	invA0 := 1.0 / (1.0 + alpha/A)

	b.b0 = (1.0 + alpha*A) * invA0
	b.b1 = (-2.0 * cosW0) * invA0
	b.b2 = (1.0 - alpha*A) * invA0
	b.a1 = (-2.0 * cosW0) * invA0
	b.a2 = (1.0 - alpha/A) * invA0
}

// ProcessSample filters a single sample with zero allocations.
func (b *Biquad) ProcessSample(x float32) float32 {
	in := float64(x)
	y := b.b0*in + b.z1
	b.z1 = flushDenormal(b.b1*in - b.a1*y + b.z2)
	b.z2 = flushDenormal(b.b2*in - b.a2*y)
	return float32(y)
}

// ProcessQuantum filters a 128-sample WebAudio quantum in place with zero allocations.
func (b *Biquad) ProcessQuantum(buf *[QuantumFrames]float32) {
	b0, b1, b2 := b.b0, b.b1, b.b2
	a1, a2 := b.a1, b.a2
	z1, z2 := b.z1, b.z2
	for i := 0; i < QuantumFrames; i++ {
		in := float64(buf[i])
		y := b0*in + z1
		z1 = b1*in - a1*y + z2
		z2 = b2*in - a2*y
		buf[i] = float32(y)
	}
	b.z1 = flushDenormal(z1)
	b.z2 = flushDenormal(z2)
}

// ProcessSlice filters an arbitrary slice in place with zero allocations.
func (b *Biquad) ProcessSlice(buf []float32) {
	b0, b1, b2 := b.b0, b.b1, b.b2
	a1, a2 := b.a1, b.a2
	z1, z2 := b.z1, b.z2
	for i := 0; i < len(buf); i++ {
		in := float64(buf[i])
		y := b0*in + z1
		z1 = b1*in - a1*y + z2
		z2 = b2*in - a2*y
		buf[i] = float32(y)
	}
	b.z1 = flushDenormal(z1)
	b.z2 = flushDenormal(z2)
}

// FractionalDelayLine is a zero-allocation fixed circular delay buffer for ITD.
type FractionalDelayLine struct {
	buf      [MaxITDDelaySamples]float32
	writePos int
}

// Reset clears all stored delay samples.
func (d *FractionalDelayLine) Reset() {
	for i := range d.buf {
		d.buf[i] = 0
	}
	d.writePos = 0
}

// PushAndRead writes sample and returns the linearly interpolated delayed sample
// at delaySamples in [0, MaxITDDelaySamples-2].
func (d *FractionalDelayLine) PushAndRead(sample float32, delaySamples float64) float32 {
	const mask = MaxITDDelaySamples - 1
	d.buf[d.writePos] = sample

	clamped := clampFloat64(delaySamples, 0, float64(MaxITDDelaySamples-2))
	intDelay := int(clamped)
	frac := float32(clamped - float64(intDelay))

	idx0 := (d.writePos - intDelay) & mask
	idx1 := (idx0 - 1) & mask
	s0 := d.buf[idx0]
	s1 := d.buf[idx1]

	d.writePos = (d.writePos + 1) & mask
	return s0 + (s1-s0)*frac
}

// DirectionFromVec3 converts a listener-space vector (+X right, +Y up, -Z forward)
// into spherical azimuth and elevation angles in radians.
// Azimuth is 0 straight ahead (-Z), +pi/2 right (+X), -pi/2 left (-X), +/-pi behind (+Z).
// Elevation is +pi/2 overhead (+Y), -pi/2 below (-Y).
func DirectionFromVec3(dx, dy, dz float64) (azimuthRad, elevationRad float64) {
	azimuthRad = math.Atan2(dx, -dz)
	horiz := math.Hypot(dx, -dz)
	elevationRad = math.Atan2(dy, horiz)
	return azimuthRad, elevationRad
}

// ComputeITDSeconds returns the signed Interaural Time Difference (ITD) in seconds
// using the Woodworth spherical-head model.
// Positive ITD means the source is to the right (left ear is delayed relative to right ear);
// negative ITD means the source is to the left (right ear is delayed relative to left ear).
func ComputeITDSeconds(azimuthRad, elevationRad float64) float64 {
	sinLat := clampFloat64(math.Sin(azimuthRad)*math.Cos(elevationRad), -1.0, 1.0)
	thetaLat := math.Asin(sinLat)
	absLat := math.Abs(thetaLat)
	mag := (DefaultHeadRadiusMeters / SpeedOfSoundMPS) * (absLat + math.Sin(absLat))
	if thetaLat < 0 {
		return -mag
	}
	return mag
}

// ComputeIPDRadians returns the Interaural Phase Difference (IPD) in radians at
// freqHz corresponding to the spherical-head ITD.
func ComputeIPDRadians(freqHz, azimuthRad, elevationRad float64) float64 {
	if freqHz <= 0 {
		return 0
	}
	return 2.0 * math.Pi * freqHz * ComputeITDSeconds(azimuthRad, elevationRad)
}

// PCACoefficients holds the 4-stage directional spectral parameters for one ear,
// derived from a low-rank PCA/spherical-basis HRTF parameterization.
type PCACoefficients struct {
	HeadShelfHz      float64
	HeadShelfDB      float64
	PinnaNotchHz     float64
	PinnaNotchQ      float64
	PinnaNotchDB     float64
	ConchaFreqHz     float64
	ConchaQ          float64
	ConchaDB         float64
	ElevationRidgeHz float64
	ElevationRidgeDB float64
}

// EvaluatePCABasis computes directional spectral filter parameters for either
// the right ear (isRightEar == true) or left ear (isRightEar == false).
func EvaluatePCABasis(azimuthRad, elevationRad float64, isRightEar bool) PCACoefficients {
	sinAz := math.Sin(azimuthRad)
	cosAz := math.Cos(azimuthRad)
	sinEl := math.Sin(elevationRad)
	cosEl := math.Cos(elevationRad)

	// Lateral projection (+1 on the ipsilateral ear, -1 on the contralateral ear).
	lat := sinAz * cosEl
	if !isRightEar {
		lat = -lat
	}

	// Stage 1: Head shadow high-shelf (contralateral attenuation, slight ipsilateral baffle boost).
	var headShelfDB float64
	if lat >= 0 {
		headShelfDB = 2.0 * lat
	} else {
		headShelfDB = 11.5 * lat // down to -11.5 dB
	}
	headShelfHz := 1450.0 + 350.0*lat

	// Stage 2: Elevation-dependent pinna notch (N1 moves from ~6.0 kHz below to ~10.4 kHz overhead).
	pinnaNotchHz := 7800.0 + 2200.0*sinEl - 400.0*cosAz
	pinnaNotchQ := 3.2 + 1.0*cosEl
	// Notch deepens in the lower/frontal hemisphere and softens overhead.
	pinnaNotchDB := -8.5*(1.0-0.55*math.Max(0, sinEl))*(0.65+0.35*math.Max(0, cosAz)) + 1.5*math.Min(0, lat)

	// Stage 3: Front-back / concha resonance for front-back disambiguation.
	conchaFreqHz := 3400.0
	conchaDB := 2.8 * cosAz * cosEl
	if cosAz < 0 {
		conchaFreqHz = 4700.0
		conchaDB = 5.2 * cosAz * cosEl // negative in the rear hemisphere
	}

	// Stage 4: Upper pinna ridge / elevation tilt above 11 kHz.
	elevationRidgeHz := 11500.0
	elevationRidgeDB := 2.5*sinEl + 2.0*cosAz*cosEl - 1.5*math.Max(0, -lat)

	return PCACoefficients{
		HeadShelfHz:      headShelfHz,
		HeadShelfDB:      headShelfDB,
		PinnaNotchHz:     pinnaNotchHz,
		PinnaNotchQ:      pinnaNotchQ,
		PinnaNotchDB:     pinnaNotchDB,
		ConchaFreqHz:     conchaFreqHz,
		ConchaQ:          1.4,
		ConchaDB:         conchaDB,
		ElevationRidgeHz: elevationRidgeHz,
		ElevationRidgeDB: elevationRidgeDB,
	}
}

// HRTFDirection describes a spatialized source relative to the listener.
type HRTFDirection struct {
	AzimuthRad        float64
	ElevationRad      float64
	Gain              float64 // Linear amplitude (e.g. distance * occlusion direct gain).
	OcclusionCutoffHz float64 // Optional lowpass cutoff in Hz; <=0 or >=20000 bypasses.
}

// HRTFPanner processes one mono source into binaural stereo 128-sample quanta
// with zero heap allocations on the audio thread.
type HRTFPanner struct {
	sampleRate float64

	delayL FractionalDelayLine
	delayR FractionalDelayLine

	filtersL [PCABasisCount]Biquad
	filtersR [PCABasisCount]Biquad

	occL Biquad
	occR Biquad

	curDelayL, targetDelayL float64
	curDelayR, targetDelayR float64
	curGain, targetGain     float64

	lastAz    float64
	lastEl    float64
	lastOccHz float64
	occActive bool
	hasDir    bool
}

// Init initializes or resets the panner for sampleRate Hz.
func (p *HRTFPanner) Init(sampleRate float64) {
	if sampleRate <= 0 {
		sampleRate = DefaultSampleRate
	}
	p.sampleRate = sampleRate
	p.delayL.Reset()
	p.delayR.Reset()
	for i := 0; i < PCABasisCount; i++ {
		p.filtersL[i].SetIdentity()
		p.filtersL[i].Reset()
		p.filtersR[i].SetIdentity()
		p.filtersR[i].Reset()
	}
	p.occL.SetIdentity()
	p.occL.Reset()
	p.occR.SetIdentity()
	p.occR.Reset()
	p.curDelayL, p.targetDelayL = 0, 0
	p.curDelayR, p.targetDelayR = 0, 0
	p.curGain, p.targetGain = 1, 1
	p.occActive = false
	p.hasDir = false
}

// NewHRTFPanner allocates and initializes a panner at sampleRate Hz.
func NewHRTFPanner(sampleRate float64) *HRTFPanner {
	p := &HRTFPanner{}
	p.Init(sampleRate)
	return p
}

// SetDirection updates target ITD, ILD/PCA filter stages, gain, and occlusion cutoff.
// Safe to call once per quantum with zero allocations.
func (p *HRTFPanner) SetDirection(dir HRTFDirection) {
	if p.sampleRate <= 0 {
		p.Init(DefaultSampleRate)
	}
	gain := dir.Gain
	if math.IsNaN(gain) || math.IsInf(gain, 0) || gain < 0 {
		gain = 0
	}
	itdSec := ComputeITDSeconds(dir.AzimuthRad, dir.ElevationRad)
	itdSamples := math.Abs(itdSec) * p.sampleRate
	if itdSec >= 0 {
		// Source on right: right ear leads (0 delay), left ear delayed.
		p.targetDelayR = 0
		p.targetDelayL = itdSamples
	} else {
		// Source on left: left ear leads (0 delay), right ear delayed.
		p.targetDelayL = 0
		p.targetDelayR = itdSamples
	}
	p.targetGain = gain

	if !p.hasDir {
		p.curDelayL = p.targetDelayL
		p.curDelayR = p.targetDelayR
		p.curGain = p.targetGain
	}

	if !p.hasDir || math.Abs(dir.AzimuthRad-p.lastAz) > 1e-4 || math.Abs(dir.ElevationRad-p.lastEl) > 1e-4 {
		cL := EvaluatePCABasis(dir.AzimuthRad, dir.ElevationRad, false)
		cR := EvaluatePCABasis(dir.AzimuthRad, dir.ElevationRad, true)
		applyPCACoeffs(&p.filtersL, p.sampleRate, cL)
		applyPCACoeffs(&p.filtersR, p.sampleRate, cR)
		p.lastAz = dir.AzimuthRad
		p.lastEl = dir.ElevationRad
	}

	occHz := dir.OcclusionCutoffHz
	if occHz > 0 && occHz < 19999.0 {
		if !p.occActive || math.Abs(occHz-p.lastOccHz) > 0.5 {
			p.occL.SetLowpass(p.sampleRate, occHz, 0.7071067811865476)
			p.occR.SetLowpass(p.sampleRate, occHz, 0.7071067811865476)
			p.lastOccHz = occHz
		}
		p.occActive = true
	} else if p.occActive {
		p.occL.SetIdentity()
		p.occR.SetIdentity()
		p.occActive = false
		p.lastOccHz = 20000
	}

	p.hasDir = true
}

func applyPCACoeffs(stages *[PCABasisCount]Biquad, sampleRate float64, c PCACoefficients) {
	stages[0].SetHighShelf(sampleRate, c.HeadShelfHz, 0.7071067811865476, c.HeadShelfDB)
	stages[1].SetPeaking(sampleRate, c.PinnaNotchHz, c.PinnaNotchQ, c.PinnaNotchDB)
	stages[2].SetPeaking(sampleRate, c.ConchaFreqHz, c.ConchaQ, c.ConchaDB)
	stages[3].SetHighShelf(sampleRate, c.ElevationRidgeHz, 0.7071067811865476, c.ElevationRidgeDB)
}

// ProcessQuantum spatializes 128 mono input samples into outLeft and outRight,
// overwriting both output buffers with zero allocations.
func (p *HRTFPanner) ProcessQuantum(mono *[QuantumFrames]float32, outLeft, outRight *[QuantumFrames]float32) {
	p.renderQuantum(mono, outLeft, outRight, false)
}

// MixQuantum spatializes 128 mono input samples and accumulates them into
// outLeft and outRight with zero allocations.
func (p *HRTFPanner) MixQuantum(mono *[QuantumFrames]float32, outLeft, outRight *[QuantumFrames]float32) {
	p.renderQuantum(mono, outLeft, outRight, true)
}

func (p *HRTFPanner) renderQuantum(mono *[QuantumFrames]float32, outLeft, outRight *[QuantumFrames]float32, accumulate bool) {
	if p.sampleRate <= 0 {
		p.Init(DefaultSampleRate)
	}
	const invN = 1.0 / float64(QuantumFrames)
	dStepL := (p.targetDelayL - p.curDelayL) * invN
	dStepR := (p.targetDelayR - p.curDelayR) * invN
	gStep := (p.targetGain - p.curGain) * invN

	dL := p.curDelayL
	dR := p.curDelayR
	g := p.curGain

	for i := 0; i < QuantumFrames; i++ {
		dL += dStepL
		dR += dStepR
		g += gStep

		in := mono[i] * float32(g)
		sL := p.delayL.PushAndRead(in, dL)
		sR := p.delayR.PushAndRead(in, dR)

		for st := 0; st < PCABasisCount; st++ {
			sL = p.filtersL[st].ProcessSample(sL)
			sR = p.filtersR[st].ProcessSample(sR)
		}
		if p.occActive {
			sL = p.occL.ProcessSample(sL)
			sR = p.occR.ProcessSample(sR)
		}

		if accumulate {
			outLeft[i] += sL
			outRight[i] += sR
		} else {
			outLeft[i] = sL
			outRight[i] = sR
		}
	}

	p.curDelayL = p.targetDelayL
	p.curDelayR = p.targetDelayR
	p.curGain = p.targetGain
}

// BinauralMixer holds a fixed pool of MaxBinauralVoices HRTF panners so mixing
// multiple spatial sources per 128-sample WebAudio quantum allocates zero bytes.
type BinauralMixer struct {
	SampleRate float64
	Panners    [MaxBinauralVoices]HRTFPanner
	Active     [MaxBinauralVoices]bool
}

// Init resets all voice slots in the mixer.
func (m *BinauralMixer) Init(sampleRate float64) {
	if sampleRate <= 0 {
		sampleRate = DefaultSampleRate
	}
	m.SampleRate = sampleRate
	for i := 0; i < MaxBinauralVoices; i++ {
		m.Panners[i].Init(sampleRate)
		m.Active[i] = false
	}
}

// MixAllQuantum clears outLeft/outRight and mixes every active voice into them
// with zero allocations.
func (m *BinauralMixer) MixAllQuantum(inputs *[MaxBinauralVoices][QuantumFrames]float32, outLeft, outRight *[QuantumFrames]float32) {
	for i := 0; i < QuantumFrames; i++ {
		outLeft[i] = 0
		outRight[i] = 0
	}
	for v := 0; v < MaxBinauralVoices; v++ {
		if !m.Active[v] {
			continue
		}
		m.Panners[v].MixQuantum(&inputs[v], outLeft, outRight)
	}
}

// SPSCRing is a lock-free single-producer single-consumer ring buffer for mono
// audio samples and 128-sample WebAudio quanta. All storage is inline, so both
// initialization and steady-state I/O are zero-allocation and safe under
// TinyGo -gc=leaking.
type SPSCRing struct {
	buf  [DefaultSPSCCapacity]float32
	_    [64]byte
	head atomic.Uint32
	_    [64]byte
	tail atomic.Uint32
	_    [64]byte
}

// Reset clears the ring indices. Must only be called when no producer or consumer
// is concurrently accessing the ring.
func (r *SPSCRing) Reset() {
	r.head.Store(0)
	r.tail.Store(0)
}

// Capacity returns the total sample capacity of the ring buffer.
func (r *SPSCRing) Capacity() int {
	return DefaultSPSCCapacity
}

// AvailableRead returns the number of samples currently available to read.
func (r *SPSCRing) AvailableRead() int {
	h := r.head.Load()
	t := r.tail.Load()
	return int(h - t)
}

// AvailableWrite returns the number of free sample slots available to write.
func (r *SPSCRing) AvailableWrite() int {
	return DefaultSPSCCapacity - r.AvailableRead()
}

// PushQuantum pushes exactly 128 samples from in into the ring. Returns false
// without partial writes if fewer than 128 free slots remain.
func (r *SPSCRing) PushQuantum(in *[QuantumFrames]float32) bool {
	h := r.head.Load()
	t := r.tail.Load()
	if uint32(DefaultSPSCCapacity)-(h-t) < QuantumFrames {
		return false
	}
	const mask = DefaultSPSCCapacity - 1
	for i := 0; i < QuantumFrames; i++ {
		r.buf[(h+uint32(i))&mask] = in[i]
	}
	r.head.Store(h + QuantumFrames)
	return true
}

// PopQuantum pops exactly 128 samples into out. Returns false without modifying
// out if fewer than 128 samples are available.
func (r *SPSCRing) PopQuantum(out *[QuantumFrames]float32) bool {
	h := r.head.Load()
	t := r.tail.Load()
	if h-t < QuantumFrames {
		return false
	}
	const mask = DefaultSPSCCapacity - 1
	for i := 0; i < QuantumFrames; i++ {
		out[i] = r.buf[(t+uint32(i))&mask]
	}
	r.tail.Store(t + QuantumFrames)
	return true
}

// Write pushes as many samples from src as fit without blocking and returns the
// count written.
func (r *SPSCRing) Write(src []float32) int {
	h := r.head.Load()
	t := r.tail.Load()
	avail := int(uint32(DefaultSPSCCapacity) - (h - t))
	n := len(src)
	if n > avail {
		n = avail
	}
	if n == 0 {
		return 0
	}
	const mask = DefaultSPSCCapacity - 1
	for i := 0; i < n; i++ {
		r.buf[(h+uint32(i))&mask] = src[i]
	}
	r.head.Store(h + uint32(n))
	return n
}

// Read pops up to len(dst) samples without blocking and returns the count read.
func (r *SPSCRing) Read(dst []float32) int {
	h := r.head.Load()
	t := r.tail.Load()
	avail := int(h - t)
	n := len(dst)
	if n > avail {
		n = avail
	}
	if n == 0 {
		return 0
	}
	const mask = DefaultSPSCCapacity - 1
	for i := 0; i < n; i++ {
		dst[i] = r.buf[(t+uint32(i))&mask]
	}
	r.tail.Store(t + uint32(n))
	return n
}

// StereoSPSCRing is a lock-free SPSC ring buffer for planar stereo 128-sample
// WebAudio quanta. Zero heap allocations on init or per-quantum I/O.
type StereoSPSCRing struct {
	left  [DefaultSPSCCapacity]float32
	right [DefaultSPSCCapacity]float32
	_     [64]byte
	head  atomic.Uint32
	_     [64]byte
	tail  atomic.Uint32
	_     [64]byte
}

// Reset clears the stereo ring indices when idle.
func (r *StereoSPSCRing) Reset() {
	r.head.Store(0)
	r.tail.Store(0)
}

// AvailableRead returns the number of stereo frames available to pop.
func (r *StereoSPSCRing) AvailableRead() int {
	return int(r.head.Load() - r.tail.Load())
}

// AvailableWrite returns the number of free stereo frames available to push.
func (r *StereoSPSCRing) AvailableWrite() int {
	return DefaultSPSCCapacity - r.AvailableRead()
}

// PushQuantum pushes one 128-frame stereo quantum. Returns false if full.
func (r *StereoSPSCRing) PushQuantum(left, right *[QuantumFrames]float32) bool {
	h := r.head.Load()
	t := r.tail.Load()
	if uint32(DefaultSPSCCapacity)-(h-t) < QuantumFrames {
		return false
	}
	const mask = DefaultSPSCCapacity - 1
	for i := 0; i < QuantumFrames; i++ {
		idx := (h + uint32(i)) & mask
		r.left[idx] = left[i]
		r.right[idx] = right[i]
	}
	r.head.Store(h + QuantumFrames)
	return true
}

// PopQuantum pops one 128-frame stereo quantum. Returns false if fewer than
// 128 frames are queued.
func (r *StereoSPSCRing) PopQuantum(left, right *[QuantumFrames]float32) bool {
	h := r.head.Load()
	t := r.tail.Load()
	if h-t < QuantumFrames {
		return false
	}
	const mask = DefaultSPSCCapacity - 1
	for i := 0; i < QuantumFrames; i++ {
		idx := (t + uint32(i)) & mask
		left[i] = r.left[idx]
		right[i] = r.right[idx]
	}
	r.tail.Store(t + QuantumFrames)
	return true
}
