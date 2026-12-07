package audiohost

import (
	"errors"
	"math"
)

// MixerBus is one bus of a mixer that the page owns, such as the browser's
// window.__gosx.audioMixer. Sources connect to Input and never set its gain:
// the bus computes the gain from its volume, mute flag and active ducks.
type MixerBus interface {
	// Input is the node sources connect to.
	Input() Node
	Volume() float64
	SetVolume(volume float64)
	Muted() bool
	SetMuted(muted bool)
	// Duck lowers the bus to the linear factor amount over seconds. The key
	// names the caller; the lowest active factor wins, so two callers cannot
	// undo each other's duck.
	Duck(key string, amount, seconds float64)
	// Unduck removes key's duck and lets the bus recover over seconds.
	Unduck(key string, seconds float64)
}

// SharedMixer is an optional Host capability. A host that implements it
// shares one AudioContext and one set of buses with every other audio path in
// the page (clips, the synth, streamed media), so a volume set through any
// path reaches all of them.
type SharedMixer interface {
	// MixerBus returns the shared bus id, creating a custom bus under parent
	// (empty means master) on first use. The standard buses already exist.
	MixerBus(id, parent string) (MixerBus, bool)
}

// PannerNode is a 3D positional source node, a WebAudio PannerNode.
type PannerNode interface {
	Node
	// SetPosition moves the source in world units.
	SetPosition(x, y, z float64) error
	// Configure sets the distance model ("inverse", "linear" or
	// "exponential"), the reference and maximum distances, and the rolloff.
	Configure(distanceModel string, refDistance, maxDistance, rolloff float64) error
}

// SpatialHost is an optional Host capability for 3D positional audio.
type SpatialHost interface {
	CreatePanner() PannerNode
	// SetListener places the shared listener. Call it each frame with the
	// camera's position, forward direction and up vector.
	SetListener(position, forward, up [3]float64) error
}

// SoundCone configures a directional 3D sound cone in degrees and outer gain [0, 1].
type SoundCone struct {
	InnerAngle float64
	OuterAngle float64
	OuterGain  float64
}

// ValidateSoundCone checks directional cone bounds.
func ValidateSoundCone(innerAngle, outerAngle, outerGain float64) error {
	for _, v := range []float64{innerAngle, outerAngle, outerGain} {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return errors.New("audio: invalid sound cone value")
		}
	}
	if innerAngle < 0 || innerAngle > 360 || outerAngle < 0 || outerAngle > 360 {
		return errors.New("audio: sound cone angles must be in [0, 360]")
	}
	if outerGain < 0 || outerGain > 1 {
		return errors.New("audio: sound cone outer gain must be in [0, 1]")
	}
	return nil
}

// DirectionalPannerNode extends PannerNode with 3D orientation and directional cones.
type DirectionalPannerNode interface {
	PannerNode
	SetOrientation(x, y, z float64) error
	SetCone(innerAngle, outerAngle, outerGain float64) error
}

// FilterableMixerBus is an optional MixerBus capability for per-bus biquad filtering.
type FilterableMixerBus interface {
	MixerBus
	SetFilter(cfg BiquadFilterConfig) error
	ClearFilter() error
}

// LimitableMixerBus is an optional MixerBus capability for per-bus peak
// limiting via a WebAudio DynamicsCompressorNode.
type LimitableMixerBus interface {
	MixerBus
	SetLimiter(cfg LimiterConfig) error
	ClearLimiter() error
}

// ReverbMixerBus is an optional MixerBus capability for reverb aux sends.
type ReverbMixerBus interface {
	MixerBus
	SetReverbSend(amount float64) error
}

// ReverbMixer is an optional SharedMixer capability for configuring global procedural reverb.
type ReverbMixer interface {
	SharedMixer
	ConfigureReverb(cfg ReverbConfig) error
}
