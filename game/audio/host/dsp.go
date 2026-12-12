package audiohost

import (
	"errors"
	"math"
)

// FilterType selects a WebAudio BiquadFilterNode response curve.
type FilterType string

const (
	FilterLowpass  FilterType = "lowpass"
	FilterHighpass FilterType = "highpass"
	FilterBandpass FilterType = "bandpass"
	FilterPeaking  FilterType = "peaking"
)

// BiquadFilterConfig configures a BiquadFilterNode.
type BiquadFilterConfig struct {
	Type      FilterType
	Frequency float64 // Cutoff or centre frequency in Hz (> 0).
	Q         float64 // Quality factor (>= 0; zero uses 1.0 when non-default).
	Gain      float64 // Gain in dB (used by peaking).
}

// BiquadFilterNode is a WebAudio BiquadFilterNode.
type BiquadFilterNode interface {
	Node
	SetType(FilterType) error
	SetFrequency(hz float64) error
	SetQ(q float64) error
	SetGain(db float64) error
	Configure(BiquadFilterConfig) error
}

// ConvolverNode is a WebAudio ConvolverNode for impulse-response reverb.
type ConvolverNode interface {
	Node
	SetBuffer(Buffer) error
	SetNormalize(bool)
}

// ReverbConfig configures procedural impulse-response reverb.
type ReverbConfig struct {
	Duration float64 // Impulse length in seconds (> 0; default 1.8).
	Decay    float64 // Exponential decay exponent (> 0; default 2.5).
	Wet      float64 // Aux return level in [0, 1].
}

// LimiterConfig configures a WebAudio DynamicsCompressorNode acting as a bus
// or master peak limiter.
type LimiterConfig struct {
	Threshold float64 // Compression threshold in dB, in [-100, 0] (default -3).
	Knee      float64 // Soft knee width in dB, in [0, 40] (default 6).
	Ratio     float64 // Compression ratio, in [1, 20] (default 12).
	Attack    float64 // Attack time in seconds, in [0, 1] (default 0.002).
	Release   float64 // Release time in seconds, in [0, 1] (default 0.12).
}

// DefaultLimiterConfig returns broadcast-safe peak-limiter defaults that stop
// stacked impacts, whistles, announcements, and crowd roars from clipping
// without audibly pumping normal mix headroom.
func DefaultLimiterConfig() LimiterConfig {
	return LimiterConfig{
		Threshold: -3,
		Knee:      6,
		Ratio:     12,
		Attack:    0.002,
		Release:   0.12,
	}
}

// ValidateLimiterConfig checks that cfg falls within WebAudio's
// DynamicsCompressorNode bounds.
func ValidateLimiterConfig(cfg LimiterConfig) error {
	for _, v := range []float64{cfg.Threshold, cfg.Knee, cfg.Ratio, cfg.Attack, cfg.Release} {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return errors.New("audio: invalid limiter parameter")
		}
	}
	if cfg.Threshold < -100 || cfg.Threshold > 0 {
		return errors.New("audio: limiter threshold must be in [-100, 0] dB")
	}
	if cfg.Knee < 0 || cfg.Knee > 40 {
		return errors.New("audio: limiter knee must be in [0, 40] dB")
	}
	if cfg.Ratio < 1 || cfg.Ratio > 20 {
		return errors.New("audio: limiter ratio must be in [1, 20]")
	}
	if cfg.Attack < 0 || cfg.Attack > 1 {
		return errors.New("audio: limiter attack must be in [0, 1] s")
	}
	if cfg.Release < 0 || cfg.Release > 1 {
		return errors.New("audio: limiter release must be in [0, 1] s")
	}
	return nil
}

// NormalizeLimiterConfig replaces an all-zero LimiterConfig with
// DefaultLimiterConfig and validates all parameters.
func NormalizeLimiterConfig(cfg LimiterConfig) (LimiterConfig, error) {
	if cfg == (LimiterConfig{}) {
		return DefaultLimiterConfig(), nil
	}
	if err := ValidateLimiterConfig(cfg); err != nil {
		return LimiterConfig{}, err
	}
	return cfg, nil
}

// DSPHost is an optional Host capability for BiquadFilterNode, ConvolverNode,
// and procedural AudioBuffer creation.
type DSPHost interface {
	CreateBiquadFilter() BiquadFilterNode
	CreateConvolver() ConvolverNode
	CreateImpulseBuffer(duration, decay float64) (Buffer, error)
}

// DelayHost is an optional Host capability for creating DelayNode instances
// (used for multi-tap early reflections and delay effects).
type DelayHost interface {
	CreateDelay(maximum float64) (DelayNode, error)
}

// ValidateFilterConfig validates a BiquadFilterConfig.
func ValidateFilterConfig(cfg BiquadFilterConfig) error {
	switch cfg.Type {
	case FilterLowpass, FilterHighpass, FilterBandpass, FilterPeaking:
	default:
		return errors.New("audio: invalid biquad filter type")
	}
	if math.IsNaN(cfg.Frequency) || math.IsInf(cfg.Frequency, 0) || cfg.Frequency <= 0 {
		return errors.New("audio: invalid biquad filter frequency")
	}
	if math.IsNaN(cfg.Q) || math.IsInf(cfg.Q, 0) || cfg.Q < 0 {
		return errors.New("audio: invalid biquad filter Q")
	}
	if math.IsNaN(cfg.Gain) || math.IsInf(cfg.Gain, 0) {
		return errors.New("audio: invalid biquad filter gain")
	}
	return nil
}

// GenerateImpulseResponse synthesizes a deterministic stereo (or N-channel)
// exponentially decaying noise impulse response for ConvolverNode reverb.
func GenerateImpulseResponse(channels, sampleRate int, duration, decay float64) ([][]float32, error) {
	if channels < 1 || sampleRate < 1 || math.IsNaN(duration) || math.IsInf(duration, 0) || duration <= 0 || math.IsNaN(decay) || math.IsInf(decay, 0) || decay <= 0 {
		return nil, errors.New("audio: invalid impulse response parameters")
	}
	length := int(math.Round(float64(sampleRate) * duration))
	if length < 1 {
		length = 1
	}
	out := make([][]float32, channels)
	seed := uint32(0x12345678)
	for ch := 0; ch < channels; ch++ {
		buf := make([]float32, length)
		for i := 0; i < length; i++ {
			seed ^= seed << 13
			seed ^= seed >> 17
			seed ^= seed << 5
			noise := (float64(seed)/float64(math.MaxUint32))*2 - 1
			env := math.Pow(1.0-float64(i)/float64(length), decay)
			buf[i] = float32(noise * env)
		}
		out[ch] = buf
	}
	return out, nil
}

// OcclusionCutoffHz maps an acoustic occlusion factor in [0, 1] to a low-pass
// cutoff frequency in Hz (20,000 Hz unoccluded down to 300 Hz fully occluded).
func OcclusionCutoffHz(occlusion float64) float64 {
	if math.IsNaN(occlusion) || occlusion <= 0 {
		return 20000
	}
	if occlusion >= 1 {
		return 300
	}
	return 20000.0 * math.Pow(300.0/20000.0, occlusion)
}
