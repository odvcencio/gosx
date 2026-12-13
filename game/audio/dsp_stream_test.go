package audio

import (
	"errors"
	"math"
	"runtime"
	"testing"
	"time"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
)

type dspFakeNode struct {
	name        string
	connectedTo []*dspFakeNode
	disconnects int
}

func (n *dspFakeNode) Connect(dst Node) {
	if raw, ok := dst.(interface{ dspRaw() *dspFakeNode }); ok {
		n.connectedTo = append(n.connectedTo, raw.dspRaw())
	}
}

func (n *dspFakeNode) Disconnect() {
	n.disconnects++
	n.connectedTo = nil
}

func (n *dspFakeNode) dspRaw() *dspFakeNode { return n }

type dspFakeGain struct {
	*dspFakeNode
	gain float64
}

func (g *dspFakeGain) SetGain(v float64) { g.gain = v }

type dspFakeCompressor struct {
	*dspFakeNode
}

func (c *dspFakeCompressor) Configure(threshold, ratio, attack, release float64) {}

type dspFakeSource struct {
	*dspFakeNode
	rate    float64
	onEnded func()
}

func (s *dspFakeSource) SetLoop(bool)              {}
func (s *dspFakeSource) SetPlaybackRate(r float64) { s.rate = r }
func (s *dspFakeSource) Start(float64)             {}
func (s *dspFakeSource) Stop(float64) {
	if s.onEnded != nil {
		fn := s.onEnded
		s.onEnded = nil
		fn()
	}
}
func (s *dspFakeSource) OnEnded(fn func()) { s.onEnded = fn }

type dspFakeFilter struct {
	*dspFakeNode
	cfg BiquadFilterConfig
}

func (f *dspFakeFilter) SetType(t FilterType) error    { f.cfg.Type = t; return nil }
func (f *dspFakeFilter) SetFrequency(hz float64) error { f.cfg.Frequency = hz; return nil }
func (f *dspFakeFilter) SetQ(q float64) error          { f.cfg.Q = q; return nil }
func (f *dspFakeFilter) SetGain(db float64) error      { f.cfg.Gain = db; return nil }
func (f *dspFakeFilter) Configure(cfg BiquadFilterConfig) error {
	if err := audiohost.ValidateFilterConfig(cfg); err != nil {
		return err
	}
	f.cfg = cfg
	return nil
}

type dspFakeConvolver struct {
	*dspFakeNode
	buffer    Buffer
	normalize bool
}

func (c *dspFakeConvolver) SetBuffer(b Buffer) error { c.buffer = b; return nil }
func (c *dspFakeConvolver) SetNormalize(n bool)      { c.normalize = n }

type dspFakePanner struct {
	*dspFakeNode
	pos   [3]float64
	dir   [3]float64
	cone  SoundCone
	cones int
	dirs  int
}

func (p *dspFakePanner) SetPosition(x, y, z float64) error                 { p.pos = [3]float64{x, y, z}; return nil }
func (p *dspFakePanner) Configure(string, float64, float64, float64) error { return nil }
func (p *dspFakePanner) SetOrientation(x, y, z float64) error {
	p.dir = [3]float64{x, y, z}
	p.dirs++
	return nil
}
func (p *dspFakePanner) SetCone(inner, outer, gain float64) error {
	if err := audiohost.ValidateSoundCone(inner, outer, gain); err != nil {
		return err
	}
	p.cone = SoundCone{InnerAngle: inner, OuterAngle: outer, OuterGain: gain}
	p.cones++
	return nil
}

type dspFakeHost struct {
	dest       *dspFakeNode
	gains      []*dspFakeGain
	filters    []*dspFakeFilter
	convolvers []*dspFakeConvolver
	panners    []*dspFakePanner
	impulses   []struct{ dur, decay float64 }
}

func newDSPFakeHost() *dspFakeHost {
	return &dspFakeHost{dest: &dspFakeNode{name: "dest"}}
}

func (h *dspFakeHost) CurrentTime() float64 { return 0 }
func (h *dspFakeHost) State() string        { return "running" }
func (h *dspFakeHost) Resume() error        { return nil }
func (h *dspFakeHost) CreateGain() GainNode {
	g := &dspFakeGain{dspFakeNode: &dspFakeNode{name: "gain"}, gain: 1}
	h.gains = append(h.gains, g)
	return g
}
func (h *dspFakeHost) CreateCompressor() CompressorNode {
	return &dspFakeCompressor{dspFakeNode: &dspFakeNode{name: "comp"}}
}
func (h *dspFakeHost) CreateSource(b Buffer) SourceNode {
	return &dspFakeSource{dspFakeNode: &dspFakeNode{name: "src"}, rate: 1}
}
func (h *dspFakeHost) Destination() Node                      { return h.dest }
func (h *dspFakeHost) DecodeAudioData([]byte) (Buffer, error) { return "buf", nil }
func (h *dspFakeHost) CreateBiquadFilter() BiquadFilterNode {
	f := &dspFakeFilter{dspFakeNode: &dspFakeNode{name: "filter"}}
	h.filters = append(h.filters, f)
	return f
}
func (h *dspFakeHost) CreateConvolver() ConvolverNode {
	c := &dspFakeConvolver{dspFakeNode: &dspFakeNode{name: "convolver"}}
	h.convolvers = append(h.convolvers, c)
	return c
}
func (h *dspFakeHost) CreateImpulseBuffer(dur, decay float64) (Buffer, error) {
	ir, err := GenerateImpulseResponse(2, 48000, dur, decay)
	if err != nil {
		return nil, err
	}
	h.impulses = append(h.impulses, struct{ dur, decay float64 }{dur, decay})
	return ir, nil
}
func (h *dspFakeHost) CreatePanner() PannerNode {
	p := &dspFakePanner{dspFakeNode: &dspFakeNode{name: "panner"}}
	h.panners = append(h.panners, p)
	return p
}
func (h *dspFakeHost) SetListener(pos, fwd, up [3]float64) error { return nil }

func containsNode(nodes []*dspFakeNode, target *dspFakeNode) bool {
	for _, n := range nodes {
		if n == target {
			return true
		}
	}
	return false
}

func TestMixerBusFilterAndReverbAuxSend(t *testing.T) {
	h := newDSPFakeHost()
	m := NewMixer(h)

	sfxBus := m.Bus(SFXBus)
	masterBus := m.Bus(MasterBus)
	sfxGain := sfxBus.gain.(*dspFakeGain)
	masterGain := masterBus.gain.(*dspFakeGain)

	// Set a bandpass filter on the sfx bus and verify serial wiring:
	// sfxGain -> filter -> masterGain.
	cfg := BiquadFilterConfig{Type: FilterBandpass, Frequency: 1400, Q: 2.2}
	if err := m.SetBusFilter(SFXBus, cfg); err != nil {
		t.Fatalf("SetBusFilter: %v", err)
	}
	if len(h.filters) != 1 || h.filters[0].cfg != cfg {
		t.Fatalf("unexpected filter state: %+v", h.filters)
	}
	fNode := h.filters[0].dspFakeNode
	if !containsNode(sfxGain.connectedTo, fNode) || !containsNode(fNode.connectedTo, masterGain.dspFakeNode) {
		t.Fatalf("expected sfxGain -> filter -> masterGain, got sfx=%v filter=%v", sfxGain.connectedTo, fNode.connectedTo)
	}

	// Send SFX to procedural reverb aux bus and configure reverb.
	if err := m.SetBusReverbSend(SFXBus, 0.4); err != nil {
		t.Fatalf("SetBusReverbSend: %v", err)
	}
	if err := m.ConfigureReverb(ReverbConfig{Duration: 2.0, Decay: 3.0, Wet: 0.5}); err != nil {
		t.Fatalf("ConfigureReverb: %v", err)
	}
	if len(h.convolvers) != 1 || h.convolvers[0].buffer == nil {
		t.Fatalf("expected convolver with procedural IR buffer")
	}
	conv := h.convolvers[0]
	ret := m.graph.reverbReturn.(*dspFakeGain)
	if !containsNode(conv.connectedTo, ret.dspFakeNode) || !containsNode(ret.dspFakeNode.connectedTo, masterGain.dspFakeNode) {
		t.Fatalf("expected convolver -> reverbReturn -> masterGain")
	}
	if ret.gain != 0.5 {
		t.Fatalf("reverbReturn gain = %v, want 0.5", ret.gain)
	}
	// Parallel aux send stays connected when clearing filter.
	if err := m.ClearBusFilter(SFXBus); err != nil {
		t.Fatalf("ClearBusFilter: %v", err)
	}
	if !containsNode(sfxGain.connectedTo, masterGain.dspFakeNode) {
		t.Fatalf("expected sfxGain -> masterGain after ClearBusFilter")
	}
	if !containsNode(sfxGain.connectedTo, sfxBus.reverbSend.(*dspFakeGain).dspFakeNode) {
		t.Fatalf("expected reverb send to stay connected after ClearBusFilter")
	}

	// Master bus must reject reverb sends to avoid feedback loops.
	if err := m.SetBusReverbSend(MasterBus, 0.5); err == nil {
		t.Fatalf("expected error sending master bus to reverb")
	}
	// Invalid filter config must fail cleanly.
	if err := m.SetBusFilter(SFXBus, BiquadFilterConfig{Type: "notch", Frequency: 500}); err == nil {
		t.Fatalf("expected error on invalid filter type")
	}
}

func TestImpulseResponseAndOcclusionCurve(t *testing.T) {
	ir, err := GenerateImpulseResponse(2, 48000, 0.25, 2.0)
	if err != nil {
		t.Fatalf("GenerateImpulseResponse: %v", err)
	}
	if len(ir) != 2 || len(ir[0]) != 12000 {
		t.Fatalf("unexpected IR dims: channels=%d len=%d", len(ir), len(ir[0]))
	}
	if OcclusionCutoffHz(0) != 20000 || OcclusionCutoffHz(1) != 300 {
		t.Fatalf("unexpected occlusion endpoints: 0=%v 1=%v", OcclusionCutoffHz(0), OcclusionCutoffHz(1))
	}
	mid := OcclusionCutoffHz(0.5)
	if mid <= 300 || mid >= 20000 || math.IsNaN(mid) {
		t.Fatalf("unexpected mid occlusion cutoff: %v", mid)
	}
}

func TestSFXVoiceConesAndOcclusion(t *testing.T) {
	h := newDSPFakeHost()
	m := NewMixer(h)
	p := NewPlayer(h, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "horn", Bus: SFXBus, Volume: 1}, "buf")
	sfx := NewSFX(m, p, SFXConfig{MaxVoices: 4})

	dir := game.Vec3{X: 0, Y: 0, Z: -1}
	cone := SoundCone{InnerAngle: 30, OuterAngle: 120, OuterGain: 0.2}
	v, err := sfx.Play(SFXRequest{
		Playback: game.AudioPlayback{
			Clip:        "horn",
			Position:    &game.Vec3{X: 3, Y: 1, Z: -4},
			RefDistance: 1,
			MaxDistance: 50,
		},
		Orientation: &dir,
		Cone:        &cone,
		Occlusion:   0.5,
	})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}
	if len(h.panners) != 1 {
		t.Fatalf("expected 1 panner, got %d", len(h.panners))
	}
	pan := h.panners[0]
	if pan.dir != [3]float64{0, 0, -1} || pan.cone != cone {
		t.Fatalf("unexpected panner dir=%v cone=%+v", pan.dir, pan.cone)
	}
	if len(h.filters) != 1 || h.filters[0].cfg.Type != FilterLowpass {
		t.Fatalf("expected lowpass occlusion filter, got %+v", h.filters)
	}
	if math.Abs(h.filters[0].cfg.Frequency-OcclusionCutoffHz(0.5)) > 1e-6 {
		t.Fatalf("unexpected initial occlusion hz: %v", h.filters[0].cfg.Frequency)
	}
	if !containsNode(v.chain.gain.(*dspFakeGain).connectedTo, h.filters[0].dspFakeNode) {
		t.Fatalf("expected gain -> occlusion filter")
	}

	// Update cone, orientation, and occlusion dynamically.
	if err := v.SetOrientation(game.Vec3{X: 1, Y: 0, Z: 0}); err != nil {
		t.Fatalf("SetOrientation: %v", err)
	}
	if err := v.SetCone(SoundCone{InnerAngle: 45, OuterAngle: 90, OuterGain: 0.1}); err != nil {
		t.Fatalf("SetCone: %v", err)
	}
	if err := v.SetOcclusion(1.0); err != nil {
		t.Fatalf("SetOcclusion: %v", err)
	}
	if h.filters[0].cfg.Frequency != 300 {
		t.Fatalf("expected 300 Hz at full occlusion, got %v", h.filters[0].cfg.Frequency)
	}
	v.Stop()

	// Pooled reuse with default omnidirectional unoccluded playback must reset cone/filter.
	v2, err := sfx.Play(SFXRequest{
		Playback: game.AudioPlayback{
			Clip:     "horn",
			Position: &game.Vec3{X: 0, Y: 0, Z: 0},
		},
	})
	if err != nil {
		t.Fatalf("Play 2: %v", err)
	}
	if pan.cone != (SoundCone{InnerAngle: 360, OuterAngle: 360, OuterGain: 0}) {
		t.Fatalf("pooled panner did not reset cone: %+v", pan.cone)
	}
	if containsNode(v2.chain.gain.(*dspFakeGain).connectedTo, h.filters[0].dspFakeNode) {
		t.Fatalf("pooled gain must bypass old occlusion filter")
	}
}

func TestStreamTrackLifecycle(t *testing.T) {
	if _, err := OpenStream(StreamOptions{}); err == nil {
		t.Fatalf("expected error for empty stream URL")
	}
	if runtime.GOOS == "js" {
		// In Node WASM without a DOM document, OpenStream fails loudly.
		if _, err := OpenStream(StreamOptions{URL: "/music/overture.ogg"}); err == nil {
			t.Fatalf("expected missing document error under js/wasm without DOM")
		}
		return
	}
	m := NewMixer(newDSPFakeHost())
	tr, err := m.OpenStream(StreamOptions{URL: "/music/overture.ogg", Loop: true, Volume: 0.75})
	if err != nil {
		t.Fatalf("OpenStream: %v", err)
	}
	if tr.Bus() != MusicBus || tr.URL() != "/music/overture.ogg" || !tr.Routed() {
		t.Fatalf("unexpected stream metadata: bus=%q url=%q routed=%v", tr.Bus(), tr.URL(), tr.Routed())
	}
	if err := tr.Play(); err != nil || !tr.Playing() {
		t.Fatalf("Play failed: err=%v playing=%v", err, tr.Playing())
	}
	tr.Seek(12.5)
	if tr.Position() != 12.5 {
		t.Fatalf("Position = %v, want 12.5", tr.Position())
	}
	tr.Pause()
	if tr.Playing() || tr.Position() != 12.5 {
		t.Fatalf("Pause state mismatch: playing=%v pos=%v", tr.Playing(), tr.Position())
	}
	tr.Stop()
	if tr.Playing() || tr.Position() != 0 {
		t.Fatalf("Stop state mismatch: playing=%v pos=%v", tr.Playing(), tr.Position())
	}
	tr.Close()
	if tr.Routed() || tr.Play() == nil {
		t.Fatalf("expected Play after Close to fail")
	}
}

type nonSharedStreamHost struct{ *dspFakeHost }

func (nonSharedStreamHost) Shared() bool { return false }

type sharedStreamHost struct{ *dspFakeHost }

func (sharedStreamHost) Shared() bool { return true }

func TestMixerOpenStreamNeedsSharedHost(t *testing.T) {
	private := NewMixer(nonSharedStreamHost{newDSPFakeHost()})
	if _, err := private.OpenStream(StreamOptions{URL: "/music/x.ogg"}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("private mixer stream err = %v, want ErrUnsupported", err)
	}
	shared := NewMixer(sharedStreamHost{newDSPFakeHost()})
	tr, err := shared.OpenStream(StreamOptions{URL: "/music/x.ogg"})
	if runtime.GOOS == "js" {
		// A shared host reaches the streaming backend. Node has no DOM.
		if err == nil || err.Error() != "audio: document unavailable for streaming" {
			t.Fatalf("shared mixer did not reach the DOM backend: %v", err)
		}
		return
	}
	if err != nil {
		t.Fatalf("shared mixer stream: %v", err)
	}
	tr.Close()
}

func TestNilStreamTrackIsSafe(t *testing.T) {
	var tr *StreamTrack
	if err := tr.Play(); err == nil {
		t.Fatal("nil track Play reported success")
	}
	tr.Pause()
	tr.Stop()
	tr.Close()
	tr.SetLoop(true)
	tr.SetVolume(0.5)
	tr.SetPlaybackRate(2)
	tr.Seek(3)
	if tr.URL() != "" || tr.Bus() != "" || tr.Position() != 0 || tr.Duration() != 0 || tr.Playing() || tr.Routed() {
		t.Fatal("nil track getters returned non-zero values")
	}
}

type pendingPlayback struct {
	streamBackend
	track            *StreamTrack
	started, release chan struct{}
}

func (p *pendingPlayback) beginPlay() (func() error, error) {
	if p.track.mu.TryLock() {
		p.track.mu.Unlock()
		return nil, errors.New("unsynchronized playback start")
	}
	return func() error { close(p.started); <-p.release; return nil }, nil
}
func (p *pendingPlayback) Close() {}

func TestStreamPlaySerializesStartButCanCloseWhilePending(t *testing.T) {
	tr := new(StreamTrack)
	b := &pendingPlayback{track: tr, started: make(chan struct{}), release: make(chan struct{})}
	tr.backend = b
	done := make(chan error, 1)
	go func() { done <- tr.Play() }()
	select {
	case err := <-done:
		t.Fatalf("play returned before settlement: %v", err)
	case <-b.started:
	case <-time.After(3 * time.Second):
		t.Fatal("play never started")
	}
	closed := make(chan struct{})
	go func() { tr.Close(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(3 * time.Second):
		close(b.release)
		t.Fatal("Close blocked on playback promise")
	}
	close(b.release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if tr.Play() == nil {
		t.Fatal("restarted a closed stream")
	}
}
