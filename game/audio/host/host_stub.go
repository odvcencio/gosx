//go:build !js || !wasm

package audiohost

import "errors"

// StubHost is an in-memory Host, SpatialHost, and DSPHost for non-WASM builds
// and tests.
type StubHost struct {
	Now         float64
	StateValue  string
	SampleRateV float64
	Dest        *StubNode
	Filters     []*StubBiquadFilter
	Convolvers  []*StubConvolver
	Delays      []*StubDelay
	Panners     []*StubPanner
	Gains       []*StubGain
	Compressors []*StubCompressor
	ListenerPos [3]float64
	ListenerFwd [3]float64
	ListenerUp  [3]float64
}

// NewStubHost creates a non-browser host implementing Host, SpatialHost, and DSPHost.
func NewStubHost() *StubHost {
	return &StubHost{
		StateValue:  "running",
		SampleRateV: 48000,
		Dest:        &StubNode{Name: "destination"},
	}
}

func (h *StubHost) CurrentTime() float64 { return h.Now }
func (h *StubHost) State() string        { return h.StateValue }
func (h *StubHost) Resume() error        { h.StateValue = "running"; return nil }
func (h *StubHost) Destination() Node    { return h.Dest }
func (h *StubHost) SampleRate() float64  { return h.SampleRateV }
func (h *StubHost) DecodeAudioData(data []byte) (Buffer, error) {
	return append([]byte(nil), data...), nil
}

func (h *StubHost) CreateGain() GainNode {
	g := &StubGain{StubNode: &StubNode{Name: "gain"}, Gain: 1}
	h.Gains = append(h.Gains, g)
	return g
}

func (h *StubHost) CreateCompressor() CompressorNode {
	c := &StubCompressor{StubNode: &StubNode{Name: "compressor"}}
	h.Compressors = append(h.Compressors, c)
	return c
}

func (h *StubHost) CreateSource(buffer Buffer) SourceNode {
	return &StubSource{StubNode: &StubNode{Name: "source"}, Buffer: buffer, Rate: 1}
}

func (h *StubHost) CreateBiquadFilter() BiquadFilterNode {
	f := &StubBiquadFilter{
		StubNode: &StubNode{Name: "biquad"},
		Config:   BiquadFilterConfig{Type: FilterLowpass, Frequency: 350, Q: 1},
	}
	h.Filters = append(h.Filters, f)
	return f
}

func (h *StubHost) CreateConvolver() ConvolverNode {
	c := &StubConvolver{StubNode: &StubNode{Name: "convolver"}, Normalize: true}
	h.Convolvers = append(h.Convolvers, c)
	return c
}

func (h *StubHost) CreateImpulseBuffer(duration, decay float64) (Buffer, error) {
	if duration <= 0 {
		duration = 1.8
	}
	if decay <= 0 {
		decay = 2.5
	}
	rate := int(h.SampleRateV)
	if rate <= 0 {
		rate = 48000
	}
	return GenerateImpulseResponse(2, rate, duration, decay)
}

type StubNode struct {
	Name        string
	Connected   []Node
	Disconnects int
}

func (n *StubNode) Connect(dst Node) { n.Connected = append(n.Connected, dst) }
func (n *StubNode) Disconnect()      { n.Connected = nil; n.Disconnects++ }

type StubGain struct {
	*StubNode
	Gain float64
}

func (g *StubGain) SetGain(v float64) { g.Gain = v }

type StubCompressor struct {
	*StubNode
	Threshold, Knee, Ratio, Attack, Release float64
}

func (c *StubCompressor) Configure(threshold, ratio, attack, release float64) {
	c.Threshold, c.Ratio, c.Attack, c.Release = threshold, ratio, attack, release
}

func (c *StubCompressor) SetKnee(db float64) {
	c.Knee = db
}

type StubSource struct {
	*StubNode
	Buffer  Buffer
	Loop    bool
	Rate    float64
	Started bool
	Stopped bool
	EndedFn func()
}

func (s *StubSource) SetLoop(loop bool)         { s.Loop = loop }
func (s *StubSource) SetPlaybackRate(r float64) { s.Rate = r }
func (s *StubSource) Start(at float64)          { s.Started = true }
func (s *StubSource) Stop(at float64) {
	s.Stopped = true
	if s.EndedFn != nil {
		fn := s.EndedFn
		s.EndedFn = nil
		fn()
	}
}
func (s *StubSource) OnEnded(fn func()) { s.EndedFn = fn }

type StubBiquadFilter struct {
	*StubNode
	Config BiquadFilterConfig
}

func (f *StubBiquadFilter) SetType(t FilterType) error {
	switch t {
	case FilterLowpass, FilterHighpass, FilterBandpass, FilterPeaking:
		f.Config.Type = t
		return nil
	}
	return errors.New("audio: invalid biquad filter type")
}

func (f *StubBiquadFilter) SetFrequency(hz float64) error {
	if !nonnegative(hz) || hz == 0 {
		return errors.New("audio: invalid biquad filter frequency")
	}
	f.Config.Frequency = hz
	return nil
}

func (f *StubBiquadFilter) SetQ(q float64) error {
	if !nonnegative(q) {
		return errors.New("audio: invalid biquad filter Q")
	}
	f.Config.Q = q
	return nil
}

func (f *StubBiquadFilter) SetGain(db float64) error {
	f.Config.Gain = db
	return nil
}

func (f *StubBiquadFilter) Configure(cfg BiquadFilterConfig) error {
	if err := ValidateFilterConfig(cfg); err != nil {
		return err
	}
	f.Config = cfg
	return nil
}

type StubConvolver struct {
	*StubNode
	Buffer    Buffer
	Normalize bool
}

func (c *StubConvolver) SetBuffer(buf Buffer) error {
	if buf == nil {
		return errors.New("audio: nil impulse buffer")
	}
	c.Buffer = buf
	return nil
}
func (c *StubConvolver) SetNormalize(n bool) { c.Normalize = n }

// StubDelay implements DelayNode on non-WASM builds.
type StubDelay struct {
	*StubNode
	MaxDelay float64
	Delay    float64
}

func (h *StubHost) CreateDelay(maximum float64) (DelayNode, error) {
	if !nonnegative(maximum) || maximum == 0 {
		return nil, errors.New("audio: invalid maximum delay")
	}
	d := &StubDelay{StubNode: &StubNode{Name: "delay"}, MaxDelay: maximum}
	h.Delays = append(h.Delays, d)
	return d, nil
}

func (d *StubDelay) SetDelay(seconds float64) error {
	if !nonnegative(seconds) || seconds > d.MaxDelay {
		return errors.New("audio: invalid delay time")
	}
	d.Delay = seconds
	return nil
}
