package audio

import (
	"math"
	"sync"
	"testing"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
)

func TestSFXUpdateAutomaticOcclusionSmoothingAndVolumePreservation(t *testing.T) {
	stub := audiohost.NewStubHost()
	m := NewMixer(stub)
	p := NewPlayer(stub, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "hum", Bus: SFXBus, Volume: 1}, "buf")

	wall := []boxAABB{{minX: -5, minY: -5, minZ: -6, maxX: 5, maxY: 5, maxZ: -5}}
	blocked := false
	rc := func(origin, dir game.Vec3, maxDist float64) (RaycastHit, bool) {
		if !blocked {
			return RaycastHit{}, false
		}
		return raycastBoxes(wall)(origin, dir, maxDist)
	}

	solver := NewOcclusionSolver(OcclusionConfig{MinDirectGain: 0.12})
	sfx := NewSFX(m, p, SFXConfig{
		OcclusionSolver:   solver,
		Raycast:           rc,
		OcclusionHalfLife: 0.1,
	})

	listener := game.Vec3{X: 0, Y: 0, Z: 0}
	_ = sfx.SetListener(listener, game.Vec3{Z: -1}, game.Vec3{Y: 1})

	sourcePos := game.Vec3{X: 0, Y: 0, Z: -10}
	v, err := sfx.Play(SFXRequest{
		Playback: game.AudioPlayback{Clip: "hum", Volume: 0.5, Position: &sourcePos},
	})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}
	v.Follow(func() (game.Vec3, bool) { return sourcePos, true })

	// 1. Open space: unoccluded, no filter allocated yet, user volume preserved.
	sfx.UpdateWithDelta(0.1)
	if len(stub.Filters) != 0 {
		t.Fatalf("expected no occlusion filter when unoccluded, got %d", len(stub.Filters))
	}
	if gain := v.chain.gain.(*audiohost.StubGain).Gain; math.Abs(gain-0.5) > 1e-6 {
		t.Fatalf("open gain = %v, want 0.5", gain)
	}

	// 2. Wall blocks path; after 1 half-life (0.1s), occlusion reaches 0.5 and
	// DirectGain reaches 0.5*(1 + 0.12) = 0.56 without clobbering userVolume (0.5).
	blocked = true
	stub.Now += 0.1
	sfx.Update()
	if len(stub.Filters) != 1 {
		t.Fatalf("expected 1 occlusion filter created, got %d", len(stub.Filters))
	}
	wantMidCutoff := OcclusionCutoffHz(0.5)
	if math.Abs(stub.Filters[0].Config.Frequency-wantMidCutoff) > 1e-5 {
		t.Fatalf("smoothed cutoff = %v, want %v", stub.Filters[0].Config.Frequency, wantMidCutoff)
	}
	if math.Abs(v.Occlusion().Occlusion-0.5) > 1e-5 {
		t.Fatalf("voice occlusion = %v, want 0.5", v.Occlusion().Occlusion)
	}
	wantGain := 0.5 * 0.56
	if gain := v.chain.gain.(*audiohost.StubGain).Gain; math.Abs(gain-wantGain) > 1e-5 {
		t.Fatalf("occluded gain = %v, want %v (userVolume 0.5 * DirectGain 0.56)", gain, wantGain)
	}

	// 3. Changing user volume via SetVolume preserves current occlusion DirectGain.
	v.SetVolume(0.8)
	if gain := v.chain.gain.(*audiohost.StubGain).Gain; math.Abs(gain-0.8*0.56) > 1e-5 {
		t.Fatalf("gain after SetVolume(0.8) = %v, want %v", gain, 0.8*0.56)
	}

	// 4. Moving source around obstacle clears occlusion smoothly back toward 20 kHz.
	sourcePos.X = 12
	for i := 0; i < 20; i++ {
		sfx.UpdateWithDelta(0.1)
	}
	if stub.Filters[0].Config.Frequency < 19500 {
		t.Fatalf("expected filter cutoff to recover near 20 kHz, got %v", stub.Filters[0].Config.Frequency)
	}
	if gain := v.chain.gain.(*audiohost.StubGain).Gain; math.Abs(gain-0.8) > 1e-3 {
		t.Fatalf("expected gain to recover to userVolume 0.8, got %v", gain)
	}
}

func TestSFXMultiTapEarlyReflectionsAndCleanup(t *testing.T) {
	stub := audiohost.NewStubHost()
	m := NewMixer(stub)
	p := NewPlayer(stub, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "clap", Bus: SFXBus, Volume: 1}, "buf")

	// Pillar blocks direct path; left & right walls create multiple early reflections.
	world := []boxAABB{
		{minX: -1.5, minY: -3, minZ: -3.5, maxX: 1.5, maxY: 3, maxZ: -2.5},
		{minX: 4.0, minY: -5, minZ: -12, maxX: 4.5, maxY: 5, maxZ: 2, absorption: 0.2},
		{minX: -5.0, minY: -5, minZ: -12, maxX: -4.5, maxY: 5, maxZ: 2, absorption: 0.35},
	}
	solver := NewOcclusionSolver(OcclusionConfig{MaxReflectionDistance: 20})
	sfx := NewSFX(m, p, SFXConfig{
		OcclusionSolver:   solver,
		Raycast:           raycastBoxes(world),
		OcclusionHalfLife: -1, // instant for deterministic tap checks
		MaxReflectionTaps: 3,
	})
	_ = sfx.SetListener(game.Vec3{X: 0, Y: 0, Z: 0}, game.Vec3{Z: -1}, game.Vec3{Y: 1})

	sourcePos := game.Vec3{X: 0, Y: 0, Z: -6}
	v, err := sfx.Play(SFXRequest{
		Playback: game.AudioPlayback{Clip: "clap", Volume: 0.5, Position: &sourcePos},
	})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}
	sfx.UpdateWithDelta(0.016)

	occ := v.Occlusion()
	if occ.ReflectionCount == 0 {
		t.Fatal("expected early reflections from side walls")
	}
	expectedTaps := occ.ReflectionCount
	if expectedTaps > 3 {
		expectedTaps = 3
	}
	if len(stub.Delays) != expectedTaps {
		t.Fatalf("created %d reflection DelayNodes, want %d", len(stub.Delays), expectedTaps)
	}

	// Verify source -> delay -> tapGain -> sfxBus wiring and positive delay/gain.
	srcNode := v.source.(*audiohost.StubSource)
	busNode := m.Bus(SFXBus).Input()
	for i := 0; i < expectedTaps; i++ {
		tap := v.chain.reflections[i]
		d := tap.delay.(*audiohost.StubDelay)
		g := tap.gain.(*audiohost.StubGain)
		if d.Delay <= 0 || d.Delay > DefaultMaxReflectionDelay {
			t.Fatalf("tap %d delay = %v, want in (0, %v]", i, d.Delay, DefaultMaxReflectionDelay)
		}
		if g.Gain <= 0 || g.Gain > 0.5 {
			t.Fatalf("tap %d gain = %v, want in (0, 0.5]", i, g.Gain)
		}
		if len(d.Connected) != 1 || d.Connected[0] != tap.gain {
			t.Fatalf("tap %d delay not connected to tap gain", i)
		}
		if len(g.Connected) != 1 || g.Connected[0] != busNode {
			t.Fatalf("tap %d gain not connected to sfx bus", i)
		}
		foundFromSrc := false
		for _, c := range srcNode.Connected {
			if c == tap.delay {
				foundFromSrc = true
				break
			}
		}
		if !foundFromSrc {
			t.Fatalf("source not connected to tap %d delay", i)
		}
	}

	// Verify SetVolume scales reflection tap gains proportionally.
	prevGain := v.chain.reflections[0].gain.(*audiohost.StubGain).Gain
	v.SetVolume(1.0)
	scaledGain := v.chain.reflections[0].gain.(*audiohost.StubGain).Gain
	if math.Abs(scaledGain-prevGain*2.0) > 1e-6 {
		t.Fatalf("tap gain after SetVolume(1.0) = %v, want %v", scaledGain, prevGain*2.0)
	}

	// Verify natural end resets & pools reflection taps without leaking active state.
	srcNode.Stop(0)
	if v.Active() {
		t.Fatal("voice should be inactive after Stop")
	}
	v2, err := sfx.Play(SFXRequest{
		Playback: game.AudioPlayback{Clip: "clap", Position: &sourcePos},
	})
	if err != nil {
		t.Fatalf("Play 2: %v", err)
	}
	for i, tap := range v2.chain.reflections {
		if tap.active || tap.gain.(*audiohost.StubGain).Gain != 0 {
			t.Fatalf("recycled reflection tap %d leaked active=%v gain=%v", i, tap.active, tap.gain.(*audiohost.StubGain).Gain)
		}
	}
	// Re-solving on v2 reuses pooled DelayNodes without allocating new ones.
	delaysBefore := len(stub.Delays)
	sfx.UpdateWithDelta(0.016)
	if len(stub.Delays) != delaysBefore {
		t.Fatalf("expected pooled DelayNode reuse, count grew from %d to %d", delaysBefore, len(stub.Delays))
	}
}

func TestSFXEarlyReflectionsGracefulFallbackWithoutDelayHost(t *testing.T) {
	// dspFakeHost implements DSPHost and SpatialHost, NOT DelayHost.
	h := newDSPFakeHost()
	m := NewMixer(h)
	p := NewPlayer(h, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "clap", Bus: SFXBus, Volume: 1}, "buf")

	world := []boxAABB{
		{minX: -1.5, minY: -3, minZ: -3.5, maxX: 1.5, maxY: 3, maxZ: -2.5},
		{minX: 4.0, minY: -5, minZ: -12, maxX: 4.5, maxY: 5, maxZ: 2, absorption: 0.2},
	}
	sfx := NewSFX(m, p, SFXConfig{
		OcclusionSolver:   NewOcclusionSolver(OcclusionConfig{}),
		Raycast:           raycastBoxes(world),
		OcclusionHalfLife: -1,
	})
	_ = sfx.SetListener(game.Vec3{}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	pos := game.Vec3{X: 0, Y: 0, Z: -6}
	v, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "clap", Position: &pos}})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}
	sfx.UpdateWithDelta(0.016)
	if v.Occlusion().Occlusion != 1 || len(h.filters) != 1 || h.filters[0].cfg.Frequency != 300 {
		t.Fatalf("expected occlusion filter to still work without DelayHost, got occ=%+v filters=%+v", v.Occlusion(), h.filters)
	}
	if len(v.chain.reflections) != 0 {
		t.Fatalf("expected 0 reflection nodes on non-DelayHost, got %d", len(v.chain.reflections))
	}

	// Non-DSP spatialHost fallback must also not error or panic.
	nonDSP, _, _ := newSFX(t, SFXConfig{
		OcclusionSolver: NewOcclusionSolver(OcclusionConfig{}),
		Raycast:         raycastBoxes(world),
	}, "clap")
	_ = nonDSP.SetListener(game.Vec3{}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
	if _, err := nonDSP.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "clap", Position: &pos}}); err != nil {
		t.Fatalf("non-DSP Play: %v", err)
	}
	nonDSP.UpdateWithDelta(0.016)
}

type raceStubHost struct {
	mu          sync.Mutex
	stub        *audiohost.StubHost
	sources     []*raceStubSource
}

type raceStubNode struct {
	mu        sync.Mutex
	connected []Node
}

func (n *raceStubNode) Connect(dst Node) {
	n.mu.Lock()
	n.connected = append(n.connected, dst)
	n.mu.Unlock()
}
func (n *raceStubNode) Disconnect() {
	n.mu.Lock()
	n.connected = nil
	n.mu.Unlock()
}

type raceStubGain struct{ *raceStubNode }

func (g *raceStubGain) SetGain(float64) {}

type raceStubFilter struct{ *raceStubNode }

func (f *raceStubFilter) SetType(FilterType) error          { return nil }
func (f *raceStubFilter) SetFrequency(float64) error        { return nil }
func (f *raceStubFilter) SetQ(float64) error                { return nil }
func (f *raceStubFilter) SetGain(float64) error             { return nil }
func (f *raceStubFilter) Configure(BiquadFilterConfig) error { return nil }

type raceStubConvolver struct{ *raceStubNode }

func (c *raceStubConvolver) SetBuffer(Buffer) error { return nil }
func (c *raceStubConvolver) SetNormalize(bool)      {}

type raceStubDelay struct{ *raceStubNode }

func (d *raceStubDelay) SetDelay(float64) error { return nil }

type raceStubPanner struct{ *raceStubNode }

func (p *raceStubPanner) SetPosition(float64, float64, float64) error        { return nil }
func (p *raceStubPanner) Configure(string, float64, float64, float64) error  { return nil }
func (p *raceStubPanner) SetOrientation(float64, float64, float64) error     { return nil }
func (p *raceStubPanner) SetCone(float64, float64, float64) error            { return nil }

type raceStubSource struct {
	*raceStubNode
	mu      sync.Mutex
	onEnded func()
}

func (s *raceStubSource) SetLoop(bool)            {}
func (s *raceStubSource) SetPlaybackRate(float64) {}
func (s *raceStubSource) Start(float64)           {}
func (s *raceStubSource) Stop(float64) {
	s.mu.Lock()
	fn := s.onEnded
	s.onEnded = nil
	s.mu.Unlock()
	if fn != nil {
		fn()
	}
}
func (s *raceStubSource) OnEnded(fn func()) {
	s.mu.Lock()
	s.onEnded = fn
	s.mu.Unlock()
}
func (s *raceStubSource) fire() {
	s.mu.Lock()
	fn := s.onEnded
	s.onEnded = nil
	s.mu.Unlock()
	if fn != nil {
		fn()
	}
}

func (h *raceStubHost) CurrentTime() float64                          { return 0 }
func (h *raceStubHost) State() string                                 { return "running" }
func (h *raceStubHost) Resume() error                                 { return nil }
func (h *raceStubHost) CreateGain() GainNode                          { return &raceStubGain{&raceStubNode{}} }
func (h *raceStubHost) CreateCompressor() CompressorNode              { return &audiohost.StubCompressor{StubNode: &audiohost.StubNode{}} }
func (h *raceStubHost) Destination() Node                             { return &raceStubNode{} }
func (h *raceStubHost) DecodeAudioData(d []byte) (Buffer, error)      { return d, nil }
func (h *raceStubHost) CreateBiquadFilter() BiquadFilterNode          { return &raceStubFilter{&raceStubNode{}} }
func (h *raceStubHost) CreateConvolver() ConvolverNode                { return &raceStubConvolver{&raceStubNode{}} }
func (h *raceStubHost) CreateDelay(float64) (DelayNode, error)        { return &raceStubDelay{&raceStubNode{}}, nil }
func (h *raceStubHost) CreatePanner() PannerNode                      { return &raceStubPanner{&raceStubNode{}} }
func (h *raceStubHost) SetListener([3]float64, [3]float64, [3]float64) error { return nil }
func (h *raceStubHost) CreateImpulseBuffer(dur, decay float64) (Buffer, error) {
	return GenerateImpulseResponse(2, 48000, dur, decay)
}
func (h *raceStubHost) CreateSource(Buffer) SourceNode {
	s := &raceStubSource{raceStubNode: &raceStubNode{}}
	h.mu.Lock()
	h.sources = append(h.sources, s)
	h.mu.Unlock()
	return s
}

func TestSFXSpatialAudioConcurrentRaceFree(t *testing.T) {
	host := &raceStubHost{stub: audiohost.NewStubHost()}
	m := NewMixer(host)
	p := NewPlayer(host, m.Graph(), nil)
	p.RegisterBuffer(game.AudioClip{ID: "shot", Bus: SFXBus, Rate: 1.2}, "shot")

	world := []boxAABB{
		{minX: -1.5, minY: -3, minZ: -3.5, maxX: 1.5, maxY: 3, maxZ: -2.5},
		{minX: 4.0, minY: -5, minZ: -12, maxX: 4.5, maxY: 5, maxZ: 2, absorption: 0.2},
	}
	sfx := NewSFX(m, p, SFXConfig{
		MaxVoices:         6,
		MaxPerClip:        4,
		OcclusionSolver:   NewOcclusionSolver(OcclusionConfig{}),
		Raycast:           raycastBoxes(world),
		OcclusionHalfLife: 0.05,
	})
	zone := NewSphereReverbZone("z", game.Vec3{}, 2, 10, ReverbZoneParams{Preset: ReverbPresetHall})
	sfx.AddReverbZone(zone)

	var wg sync.WaitGroup
	// 1. Voice spawners & mutators.
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				pos := game.Vec3{X: float64(i % 5), Z: -6}
				vel := game.Vec3{X: float64((i % 3) - 1) * 20}
				v, err := sfx.Play(SFXRequest{
					Playback: game.AudioPlayback{Clip: "shot", Volume: 0.7, Position: &pos},
					Velocity: &vel,
					Priority: i % 3,
				})
				if err != nil {
					continue
				}
				v.Follow(func() (game.Vec3, bool) {
					return game.Vec3{X: float64(id), Z: -6}, i%5 != 0
				})
				v.SetVolume(0.5)
				v.SetVelocity(game.Vec3{X: 15})
				v.SetPlaybackRate(1.1)
				if i%4 == 0 {
					v.Stop()
				}
			}
		}(g)
	}

	// 2. Frame updaters + listener/zone mutators.
	for g := 0; g < 2; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 40; i++ {
				_ = sfx.SetListener(game.Vec3{X: float64(i % 4)}, game.Vec3{Z: -1}, game.Vec3{Y: 1})
				sfx.SetListenerVelocity(game.Vec3{X: float64(i % 10)})
				if i%10 == 0 {
					sfx.RemoveReverbZone(zone)
					sfx.AddReverbZone(zone)
				}
				sfx.UpdateWithDelta(0.016)
			}
		}(g)
	}

	// 3. Natural end callbacks.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 80; i++ {
			host.mu.Lock()
			var src *raceStubSource
			if n := len(host.sources); n > 0 {
				src = host.sources[(i*5)%n]
			}
			host.mu.Unlock()
			if src != nil {
				src.fire()
			}
		}
	}()

	wg.Wait()
	sfx.StopAll()
	if st := sfx.Stats(); st.Active != 0 {
		t.Fatalf("active voices after StopAll = %d, want 0", st.Active)
	}
}
