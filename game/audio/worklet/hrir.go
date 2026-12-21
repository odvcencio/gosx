package worklet

import (
	"fmt"
	"math"
	"sort"
)

const hrirFFTSize = 2 * QuantumFrames

// HRIRMeasurement is a pair of measured head-related impulse responses at one
// azimuth/elevation direction. Angles are in radians and the responses are
// mono-to-left-ear and mono-to-right-ear FIR taps at the convolver's sample
// rate.
type HRIRMeasurement struct {
	AzimuthRad   float64
	ElevationRad float64
	Left         []float32
	Right        []float32
}

type hrirGridKey struct {
	azimuth, elevation uint64
}

// HRIRSet owns a validated, immutable rectangular grid of measured HRIRs.
// Construct sets with NewHRIRSet so caller mutations cannot affect rendering.
type HRIRSet struct {
	measurements []HRIRMeasurement
	azimuths     []float64
	elevations   []float64
	grid         map[hrirGridKey]int
	length       int
}

// NewHRIRSet copies and validates a complete rectangular grid of HRIR
// measurements. Azimuths wrap around the -pi/pi seam; elevations are clamped
// only when querying and must be within [-pi/2, pi/2] in the set.
func NewHRIRSet(measurements []HRIRMeasurement) (*HRIRSet, error) {
	if len(measurements) == 0 {
		return nil, fmt.Errorf("HRIR set has no measurements")
	}
	set := &HRIRSet{
		measurements: make([]HRIRMeasurement, len(measurements)),
		grid:         make(map[hrirGridKey]int, len(measurements)),
	}
	for i, measurement := range measurements {
		if !finiteHRIR(measurement.AzimuthRad) || !finiteHRIR(measurement.ElevationRad) || measurement.ElevationRad < -math.Pi/2 || measurement.ElevationRad > math.Pi/2 {
			return nil, fmt.Errorf("HRIR measurement %d has invalid direction", i)
		}
		if len(measurement.Left) == 0 || len(measurement.Left) != len(measurement.Right) {
			return nil, fmt.Errorf("HRIR measurement %d must have non-empty equal-length ears", i)
		}
		if i == 0 {
			set.length = len(measurement.Left)
		} else if len(measurement.Left) != set.length {
			return nil, fmt.Errorf("HRIR measurement %d has inconsistent response length", i)
		}
		elevation := measurement.ElevationRad
		if elevation == 0 {
			elevation = 0
		}
		az := normalizeAzimuth(measurement.AzimuthRad)
		key := hrirGridKey{math.Float64bits(az), math.Float64bits(elevation)}
		if _, exists := set.grid[key]; exists {
			return nil, fmt.Errorf("duplicate HRIR direction at measurement %d", i)
		}
		copyMeasurement := HRIRMeasurement{
			AzimuthRad: az, ElevationRad: elevation,
			Left: append([]float32(nil), measurement.Left...), Right: append([]float32(nil), measurement.Right...),
		}
		for _, samples := range [][]float32{copyMeasurement.Left, copyMeasurement.Right} {
			for _, sample := range samples {
				if math.IsNaN(float64(sample)) || math.IsInf(float64(sample), 0) {
					return nil, fmt.Errorf("HRIR measurement %d contains a non-finite sample", i)
				}
			}
		}
		set.measurements[i] = copyMeasurement
		set.grid[key] = i
		set.azimuths = append(set.azimuths, az)
		set.elevations = append(set.elevations, elevation)
	}
	set.azimuths = uniqueSorted(set.azimuths)
	set.elevations = uniqueSorted(set.elevations)
	if len(set.azimuths)*len(set.elevations) != len(set.measurements) {
		return nil, fmt.Errorf("HRIR measurements do not form a complete azimuth/elevation grid")
	}
	for _, az := range set.azimuths {
		for _, elevation := range set.elevations {
			if _, ok := set.grid[hrirGridKey{math.Float64bits(az), math.Float64bits(elevation)}]; !ok {
				return nil, fmt.Errorf("HRIR measurements do not form a complete azimuth/elevation grid")
			}
		}
	}
	return set, nil
}

func finiteHRIR(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

func normalizeAzimuth(v float64) float64 {
	v = math.Mod(v+math.Pi, 2*math.Pi)
	if v < 0 {
		v += 2 * math.Pi
	}
	return v - math.Pi
}

func uniqueSorted(values []float64) []float64 {
	sort.Float64s(values)
	out := values[:0]
	for _, value := range values {
		if len(out) == 0 || out[len(out)-1] != value {
			out = append(out, value)
		}
	}
	return out
}

// HRIRConvolver performs stereo partitioned overlap-add convolution in fixed
// 128-sample quanta. Set construction and direction changes may allocate, but
// ProcessQuantum uses only memory prepared by Init and makes no heap
// allocations.
type HRIRConvolver struct {
	set        *HRIRSet
	partitions int
	filtersL   []complex128
	filtersR   []complex128
	history    []complex128
	fftBuffer  []complex128
	accumL     []complex128
	accumR     []complex128
	overlapL   [QuantumFrames]float32
	overlapR   [QuantumFrames]float32
	head       int
	azimuth    float64
	elevation  float64
	hasDir     bool
}

// NewHRIRConvolver creates a ready convolver for set. Invalid or nil sets
// leave the returned convolver uninitialized; use Init to observe errors.
func NewHRIRConvolver(set *HRIRSet) *HRIRConvolver {
	c := &HRIRConvolver{}
	if set != nil {
		_ = c.Init(set)
	}
	return c
}

// Init prepares all state and selects the front direction. It is intended for
// setup, not for the real-time audio callback.
func (c *HRIRConvolver) Init(set *HRIRSet) error {
	if c == nil || set == nil || set.length == 0 {
		return fmt.Errorf("cannot initialize HRIR convolver without a valid set")
	}
	partitions := (set.length + QuantumFrames - 1) / QuantumFrames
	if partitions <= 0 || partitions > int(^uint(0)>>1)/hrirFFTSize {
		return fmt.Errorf("HRIR set is too large")
	}
	c.set = set
	c.partitions = partitions
	c.filtersL = make([]complex128, partitions*hrirFFTSize)
	c.filtersR = make([]complex128, partitions*hrirFFTSize)
	c.history = make([]complex128, partitions*hrirFFTSize)
	c.fftBuffer = make([]complex128, hrirFFTSize)
	c.accumL = make([]complex128, hrirFFTSize)
	c.accumR = make([]complex128, hrirFFTSize)
	c.overlapL = [QuantumFrames]float32{}
	c.overlapR = [QuantumFrames]float32{}
	c.head = -1
	c.hasDir = false
	if !c.SetDirection(0, 0) {
		return fmt.Errorf("HRIR set cannot represent front direction")
	}
	return nil
}

// SetHRIRSet replaces the measurements and resets convolution history.
func (c *HRIRConvolver) SetHRIRSet(set *HRIRSet) error { return c.Init(set) }

// SetHRIRs validates, copies, and installs user-supplied measurements.
func (c *HRIRConvolver) SetHRIRs(measurements []HRIRMeasurement) error {
	set, err := NewHRIRSet(measurements)
	if err != nil {
		return err
	}
	return c.Init(set)
}

// SetDirection bilinearly interpolates the measured HRIRs surrounding the
// requested direction and transforms their partitions into the frequency
// domain. Returns false for invalid directions or an uninitialized convolver.
func (c *HRIRConvolver) SetDirection(azimuthRad, elevationRad float64) bool {
	if c == nil || c.set == nil || !finiteHRIR(azimuthRad) || !finiteHRIR(elevationRad) {
		return false
	}
	azimuthRad = normalizeAzimuth(azimuthRad)
	elevationRad = math.Max(-math.Pi/2, math.Min(math.Pi/2, elevationRad))
	if c.hasDir && c.azimuth == azimuthRad && c.elevation == elevationRad {
		return true
	}
	az0, az1, azMix := azimuthBracket(c.set.azimuths, azimuthRad)
	el0, el1, elMix := linearBracket(c.set.elevations, elevationRad)
	m00 := c.set.measurements[c.set.grid[hrirGridKey{math.Float64bits(c.set.azimuths[az0]), math.Float64bits(c.set.elevations[el0])}]]
	m10 := c.set.measurements[c.set.grid[hrirGridKey{math.Float64bits(c.set.azimuths[az1]), math.Float64bits(c.set.elevations[el0])}]]
	m01 := c.set.measurements[c.set.grid[hrirGridKey{math.Float64bits(c.set.azimuths[az0]), math.Float64bits(c.set.elevations[el1])}]]
	m11 := c.set.measurements[c.set.grid[hrirGridKey{math.Float64bits(c.set.azimuths[az1]), math.Float64bits(c.set.elevations[el1])}]]
	w00 := (1 - azMix) * (1 - elMix)
	w10 := azMix * (1 - elMix)
	w01 := (1 - azMix) * elMix
	w11 := azMix * elMix
	for partition := 0; partition < c.partitions; partition++ {
		start := partition * QuantumFrames
		for ear := 0; ear < 2; ear++ {
			buf := c.fftBuffer
			clear(buf)
			for i := 0; i < QuantumFrames && start+i < c.set.length; i++ {
				a, b, d, e := m00.Left, m10.Left, m01.Left, m11.Left
				if ear == 1 {
					a, b, d, e = m00.Right, m10.Right, m01.Right, m11.Right
				}
				buf[i] = complex(float64(a[start+i])*w00+float64(b[start+i])*w10+float64(d[start+i])*w01+float64(e[start+i])*w11, 0)
			}
			fftHRIR(buf, false)
			filters := c.filtersL
			if ear == 1 {
				filters = c.filtersR
			}
			copy(filters[partition*hrirFFTSize:(partition+1)*hrirFFTSize], buf)
		}
	}
	c.azimuth, c.elevation, c.hasDir = azimuthRad, elevationRad, true
	return true
}

func azimuthBracket(values []float64, query float64) (int, int, float64) {
	if len(values) == 1 {
		return 0, 0, 0
	}
	for i := 0; i < len(values)-1; i++ {
		if query >= values[i] && query <= values[i+1] {
			return i, i + 1, (query - values[i]) / (values[i+1] - values[i])
		}
	}
	last := len(values) - 1
	if query < values[0] {
		query += 2 * math.Pi
		return last, 0, (query - values[last]) / (values[0] + 2*math.Pi - values[last])
	}
	return last, 0, (query - values[last]) / (values[0] + 2*math.Pi - values[last])
}

func linearBracket(values []float64, query float64) (int, int, float64) {
	if len(values) == 1 || query <= values[0] {
		return 0, 0, 0
	}
	last := len(values) - 1
	if query >= values[last] {
		return last, last, 0
	}
	for i := 0; i < last; i++ {
		if query <= values[i+1] {
			return i, i + 1, (query - values[i]) / (values[i+1] - values[i])
		}
	}
	return last, last, 0
}

// ProcessQuantum convolves one mono input block to stereo. Output is replaced,
// not accumulated. All buffers are fixed or preallocated during Init.
func (c *HRIRConvolver) ProcessQuantum(input, outLeft, outRight *[QuantumFrames]float32) {
	if outLeft == nil || outRight == nil {
		return
	}
	if c == nil || c.set == nil || input == nil || c.partitions == 0 {
		clear(outLeft[:])
		clear(outRight[:])
		return
	}
	c.head = (c.head + 1) % c.partitions
	for i := 0; i < QuantumFrames; i++ {
		c.fftBuffer[i] = complex(float64(input[i]), 0)
		c.fftBuffer[QuantumFrames+i] = 0
	}
	fftHRIR(c.fftBuffer, false)
	copy(c.history[c.head*hrirFFTSize:(c.head+1)*hrirFFTSize], c.fftBuffer)
	clear(c.accumL)
	clear(c.accumR)
	for partition := 0; partition < c.partitions; partition++ {
		historyIndex := c.head - partition
		if historyIndex < 0 {
			historyIndex += c.partitions
		}
		history := c.history[historyIndex*hrirFFTSize : (historyIndex+1)*hrirFFTSize]
		filterL := c.filtersL[partition*hrirFFTSize : (partition+1)*hrirFFTSize]
		filterR := c.filtersR[partition*hrirFFTSize : (partition+1)*hrirFFTSize]
		for bin := 0; bin < hrirFFTSize; bin++ {
			c.accumL[bin] += history[bin] * filterL[bin]
			c.accumR[bin] += history[bin] * filterR[bin]
		}
	}
	fftHRIR(c.accumL, true)
	fftHRIR(c.accumR, true)
	for i := 0; i < QuantumFrames; i++ {
		outLeft[i] = float32(real(c.accumL[i])) + c.overlapL[i]
		outRight[i] = float32(real(c.accumR[i])) + c.overlapR[i]
		c.overlapL[i] = float32(real(c.accumL[QuantumFrames+i]))
		c.overlapR[i] = float32(real(c.accumR[QuantumFrames+i]))
	}
}

func fftHRIR(data []complex128, inverse bool) {
	n := len(data)
	for i, j := 1, 0; i < n; i++ {
		bit := n >> 1
		for ; j&bit != 0; bit >>= 1 {
			j ^= bit
		}
		j ^= bit
		if i < j {
			data[i], data[j] = data[j], data[i]
		}
	}
	for size := 2; size <= n; size <<= 1 {
		angle := 2 * math.Pi / float64(size)
		if !inverse {
			angle = -angle
		}
		root := complex(math.Cos(angle), math.Sin(angle))
		for start := 0; start < n; start += size {
			w := complex(1, 0)
			half := size / 2
			for j := 0; j < half; j++ {
				even := data[start+j]
				odd := data[start+j+half] * w
				data[start+j] = even + odd
				data[start+j+half] = even - odd
				w *= root
			}
		}
	}
	if inverse {
		scale := complex(float64(n), 0)
		for i := range data {
			data[i] /= scale
		}
	}
}
