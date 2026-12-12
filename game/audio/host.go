package audio

import audiohost "m31labs.dev/gosx/game/audio/host"

// The low-level contracts live in game/audio/host so browser clients can use
// them without importing the manifest player or the server game runtime.
type Buffer = audiohost.Buffer
type Node = audiohost.Node
type GainNode = audiohost.GainNode
type CompressorNode = audiohost.CompressorNode
type KneeCompressorNode = audiohost.KneeCompressorNode
type SourceNode = audiohost.SourceNode
type ScheduledSource = audiohost.ScheduledSource
type Host = audiohost.Host
type HostOptions = audiohost.HostOptions
type WorkletOptions = audiohost.WorkletOptions
type RegionSourceNode = audiohost.RegionSourceNode
type TargetGainNode = audiohost.TargetGainNode
type Parameter = audiohost.Parameter
type AutomatedGainNode = audiohost.AutomatedGainNode
type Waveform = audiohost.Waveform
type OscillatorNode = audiohost.OscillatorNode
type StereoPannerNode = audiohost.StereoPannerNode
type DelayNode = audiohost.DelayNode
type Voice = audiohost.Voice
type MixerBus = audiohost.MixerBus
type SharedMixer = audiohost.SharedMixer
type PannerNode = audiohost.PannerNode
type SpatialHost = audiohost.SpatialHost
type FilterType = audiohost.FilterType
type BiquadFilterConfig = audiohost.BiquadFilterConfig
type BiquadFilterNode = audiohost.BiquadFilterNode
type ConvolverNode = audiohost.ConvolverNode
type ReverbConfig = audiohost.ReverbConfig
type LimiterConfig = audiohost.LimiterConfig
type DSPHost = audiohost.DSPHost
type DelayHost = audiohost.DelayHost
type SoundCone = audiohost.SoundCone
type DirectionalPannerNode = audiohost.DirectionalPannerNode
type FilterableMixerBus = audiohost.FilterableMixerBus
type LimitableMixerBus = audiohost.LimitableMixerBus
type ReverbMixerBus = audiohost.ReverbMixerBus
type ReverbMixer = audiohost.ReverbMixer

const (
	FilterLowpass  = audiohost.FilterLowpass
	FilterHighpass = audiohost.FilterHighpass
	FilterBandpass = audiohost.FilterBandpass
	FilterPeaking  = audiohost.FilterPeaking
)

func DefaultLimiterConfig() LimiterConfig {
	return audiohost.DefaultLimiterConfig()
}

func ValidateLimiterConfig(cfg LimiterConfig) error {
	return audiohost.ValidateLimiterConfig(cfg)
}

func NormalizeLimiterConfig(cfg LimiterConfig) (LimiterConfig, error) {
	return audiohost.NormalizeLimiterConfig(cfg)
}

func GenerateImpulseResponse(channels, sampleRate int, duration, decay float64) ([][]float32, error) {
	return audiohost.GenerateImpulseResponse(channels, sampleRate, duration, decay)
}

func OcclusionCutoffHz(occlusion float64) float64 {
	return audiohost.OcclusionCutoffHz(occlusion)
}

func NewVoice(source ScheduledSource, onEnded func(), nodes ...Node) *Voice {
	return audiohost.NewVoice(source, onEnded, nodes...)
}

const (
	Sine     = audiohost.Sine
	Square   = audiohost.Square
	Sawtooth = audiohost.Sawtooth
	Triangle = audiohost.Triangle
)

var ErrClosed = audiohost.ErrClosed
var ErrUnsupported = audiohost.ErrUnsupported

func StartRegion(source SourceNode, at, offset, duration float64) error {
	return audiohost.StartRegion(source, at, offset, duration)
}
func SetLoopRegion(source SourceNode, start, end float64) error {
	return audiohost.SetLoopRegion(source, start, end)
}
func SetGainTarget(gain GainNode, value, at, timeConstant float64) error {
	return audiohost.SetGainTarget(gain, value, at, timeConstant)
}
