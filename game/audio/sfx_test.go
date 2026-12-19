package audio

import (
	"errors"
	"sync"
	"testing"
	"time"

	"m31labs.dev/gosx/game"
)

type fakePanner struct {
	*fakeNode
	pos       [3]float64
	positions int
	model     string
	ref, max  float64
	rolloff   float64
}

func (p *fakePanner) SetPosition(x, y, z float64) error {
	p.pos = [3]float64{x, y, z}
	p.positions++
	return nil
}
func (p *fakePanner) Configure(model string, ref, max, rolloff float64) error {
	p.model, p.ref, p.max, p.rolloff = model, ref, max, rolloff
	return nil
}

type spatialHost struct {
	*fakeHost
	sources                  []*fakeSource
	panners                  []*fakePanner
	listenerPos, fwd, upSeen [3]float64
}

func (h *spatialHost) CreateSource(b Buffer) SourceNode {
	s := h.fakeHost.CreateSource(b).(*fakeSource)
	h.sources = append(h.sources, s)
	return s
}
func (h *spatialHost) CreatePanner() PannerNode {
	p := &fakePanner{fakeNode: &fakeNode{name: "panner"}}
	h.panners = append(h.panners, p)
	return p
}
func (h *spatialHost) SetListener(pos, fwd, up [3]float64) error {
	h.listenerPos, h.fwd, h.upSeen = pos, fwd, up
	return nil
}

func newSFX(t *testing.T, cfg SFXConfig, clips ...string) (*SFX, *spatialHost, *Mixer) {
	t.Helper()
	host := &spatialHost{fakeHost: newFakeHost()}
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	for _, id := range clips {
		player.RegisterBuffer(game.AudioClip{ID: game.AssetID(id)}, id)
	}
	return NewSFX(mixer, player, cfg), host, mixer
}

func TestSFXPlaysOnSFXBusByDefault(t *testing.T) {
	sfx, host, mixer := newSFX(t, SFXConfig{}, "hit")
	v, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "hit", Volume: 0.5}})
	if err != nil {
		t.Fatal(err)
	}
	src := host.sources[0]
	if len(src.started) != 1 {
		t.Fatal("source not started")
	}
	// source -> gain -> sfx bus
	gainNode := src.connectedTo[0]
	if len(gainNode.connectedTo) != 1 || gainNode.connectedTo[0] != mixer.Bus(SFXBus).gain.(*fakeGain).fakeNode {
		t.Fatal("voice is not routed to the sfx bus")
	}
	if !v.Active() {
		t.Fatal("voice not active")
	}
	src.fire()
	if v.Active() {
		t.Fatal("voice still active after end")
	}
}

func TestSFXReusesPooledNodes(t *testing.T) {
	sfx, host, _ := newSFX(t, SFXConfig{}, "hit")
	for i := 0; i < 50; i++ {
		if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "hit"}}); err != nil {
			t.Fatal(err)
		}
		host.sources[len(host.sources)-1].fire()
	}
	st := sfx.Stats()
	if st.Created != 1 {
		t.Fatalf("created %d gain chains for 50 sequential plays, want 1", st.Created)
	}
	if st.Pooled != 1 || st.Active != 0 {
		t.Fatalf("stats = %+v", st)
	}
}

func TestSFXPerClipLimitStealsOldest(t *testing.T) {
	sfx, host, _ := newSFX(t, SFXConfig{MaxPerClip: 2}, "shot")
	var vs []*SFXVoice
	for i := 0; i < 3; i++ {
		v, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "shot"}})
		if err != nil {
			t.Fatal(err)
		}
		vs = append(vs, v)
	}
	if vs[0].Active() || !vs[1].Active() || !vs[2].Active() {
		t.Fatal("per-clip limit should steal the oldest voice")
	}
	if len(host.sources[0].stopped) != 1 {
		t.Fatal("stolen source was not stopped")
	}
	if sfx.Stats().Active != 2 {
		t.Fatalf("active = %d", sfx.Stats().Active)
	}
}

func TestSFXBothVoiceLimitsStealSameClipAndCleanUp(t *testing.T) {
	sfx, host, _ := newSFX(t, SFXConfig{MaxVoices: 2, MaxPerClip: 1}, "shot", "other")
	shot, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "shot"}})
	if err != nil {
		t.Fatal(err)
	}
	other, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "other"}})
	if err != nil {
		t.Fatal(err)
	}

	// A replacement that cannot resolve must not disturb either live handle.
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "missing"}}); err == nil {
		t.Fatal("expected failed replacement for unknown clip")
	}
	if !shot.Active() || !other.Active() || sfx.Stats().Active != 2 {
		t.Fatalf("failed replacement changed live voices: shot=%v other=%v stats=%+v", shot.Active(), other.Active(), sfx.Stats())
	}

	replacement, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "shot"}})
	if err != nil {
		t.Fatal(err)
	}
	if shot.Active() || !other.Active() || !replacement.Active() {
		t.Fatal("same-clip replacement should steal only the old shot voice")
	}
	if st := sfx.Stats(); st.Active != 2 || st.Stolen != 1 {
		t.Fatalf("after replacement stats = %+v, want two active and one steal", st)
	}
	if len(host.sources[0].stopped) != 1 {
		t.Fatalf("stolen shot stop calls = %d, want 1", len(host.sources[0].stopped))
	}

	// Stopping the replacement interrupts it; ending the other source drains the
	// pool back to its empty baseline and leaves all old handles inactive.
	replacement.Stop()
	host.sources[1].fire()
	if shot.Active() || other.Active() || replacement.Active() || sfx.Stats().Active != 0 {
		t.Fatalf("voice handles did not return to baseline: stats=%+v", sfx.Stats())
	}
}

func TestSFXPriorityProtectsImportantVoices(t *testing.T) {
	sfx, _, _ := newSFX(t, SFXConfig{MaxVoices: 2, MaxPerClip: 9}, "a", "b", "c")
	hi, _ := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "a"}, Priority: 5})
	lo, _ := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "b"}, Priority: 1})

	// A low priority request cannot displace either voice.
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "c"}, Priority: 0}); !errors.Is(err, ErrVoiceDropped) {
		t.Fatalf("err = %v, want ErrVoiceDropped", err)
	}
	// A mid priority request takes the low priority voice, not the high one.
	mid, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "c"}, Priority: 3})
	if err != nil {
		t.Fatal(err)
	}
	if lo.Active() || !hi.Active() || !mid.Active() {
		t.Fatal("wrong voice was stolen")
	}
	st := sfx.Stats()
	if st.Dropped != 1 || st.Stolen != 1 {
		t.Fatalf("stats = %+v", st)
	}
}

func TestSFXPositionalVoiceUsesPannerAndFollowsObject(t *testing.T) {
	sfx, host, _ := newSFX(t, SFXConfig{}, "boom")
	pos := game.Vec3{X: 1, Y: 2, Z: 3}
	v, err := sfx.Play(SFXRequest{Playback: game.AudioAt(pos, game.AudioPlayback{Clip: "boom", RefDistance: 2, MaxDistance: 50, RolloffFactor: 1.5})})
	if err != nil {
		t.Fatal(err)
	}
	p := host.panners[0]
	if p.pos != [3]float64{1, 2, 3} || p.ref != 2 || p.max != 50 || p.rolloff != 1.5 {
		t.Fatalf("panner = %+v", p)
	}

	obj := game.Vec3{X: 10}
	alive := true
	v.Follow(func() (game.Vec3, bool) { return obj, alive })
	sfx.Update()
	if p.pos[0] != 10 {
		t.Fatalf("panner x = %v, want 10", p.pos[0])
	}
	obj.X = 20
	sfx.Update()
	if p.pos[0] != 20 {
		t.Fatalf("panner x = %v, want 20", p.pos[0])
	}
	alive = false
	obj.X = 99
	sfx.Update()
	sfx.Update()
	if p.pos[0] != 20 {
		t.Fatalf("voice kept following a dead object: x = %v", p.pos[0])
	}
}

func TestSFXPositionalNeedsSpatialHost(t *testing.T) {
	host := newFakeHost()
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	player.RegisterBuffer(game.AudioClip{ID: "x"}, "x")
	sfx := NewSFX(mixer, player, SFXConfig{})
	_, err := sfx.Play(SFXRequest{Playback: game.AudioAt(game.Vec3{}, game.AudioPlayback{Clip: "x"})})
	if !errors.Is(err, ErrUnsupported) {
		t.Fatalf("err = %v, want ErrUnsupported", err)
	}
	if err := sfx.SetListener(game.Vec3{}, game.Vec3{Z: -1}, game.Vec3{Y: 1}); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("listener err = %v", err)
	}
}

func TestSFXListenerLookAtNormalizesForward(t *testing.T) {
	sfx, host, _ := newSFX(t, SFXConfig{})
	if err := sfx.SetListenerLookAt(game.Vec3{X: 1}, game.Vec3{X: 1, Z: -5}, game.Vec3{Y: 1}); err != nil {
		t.Fatal(err)
	}
	if host.listenerPos != [3]float64{1, 0, 0} || host.fwd != [3]float64{0, 0, -1} || host.upSeen != [3]float64{0, 1, 0} {
		t.Fatalf("listener = %v %v %v", host.listenerPos, host.fwd, host.upSeen)
	}
}

func TestSFXStopAndUnknownClip(t *testing.T) {
	sfx, _, _ := newSFX(t, SFXConfig{}, "a")
	v, _ := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "a"}})
	v.Stop()
	v.Stop()
	if v.Active() || sfx.Stats().Active != 0 {
		t.Fatal("voice not stopped")
	}
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "missing"}}); err == nil {
		t.Fatal("expected error for unknown clip")
	}
	// Stop() is not counted as a steal.
	if sfx.Stats().Stolen != 0 {
		t.Fatalf("stolen = %d", sfx.Stats().Stolen)
	}
}

type safeFakeNode struct {
	mu          sync.Mutex
	disconnects int
}

func (n *safeFakeNode) Connect(Node) {}
func (n *safeFakeNode) Disconnect() {
	n.mu.Lock()
	n.disconnects++
	n.mu.Unlock()
}

type safeFakeGain struct{ *safeFakeNode }

func (g *safeFakeGain) SetGain(float64) {}

type safeFakeCompressor struct{ *safeFakeNode }

func (c *safeFakeCompressor) Configure(float64, float64, float64, float64) {}

type safeFakeSource struct {
	*safeFakeNode
	mu      sync.Mutex
	onEnded func()
}

func (s *safeFakeSource) SetLoop(bool)            {}
func (s *safeFakeSource) SetPlaybackRate(float64) {}
func (s *safeFakeSource) Start(float64)           {}
func (s *safeFakeSource) Stop(float64) {
	s.mu.Lock()
	fn := s.onEnded
	s.onEnded = nil
	s.mu.Unlock()
	if fn != nil {
		fn()
	}
}
func (s *safeFakeSource) OnEnded(fn func()) {
	s.mu.Lock()
	s.onEnded = fn
	s.mu.Unlock()
}
func (s *safeFakeSource) fire() {
	s.mu.Lock()
	fn := s.onEnded
	s.onEnded = nil
	s.mu.Unlock()
	if fn != nil {
		fn()
	}
}

type safeFakeHost struct {
	mu      sync.Mutex
	sources []*safeFakeSource
	dest    *safeFakeNode
}

func (h *safeFakeHost) CurrentTime() float64 { return 0 }
func (h *safeFakeHost) State() string        { return "running" }
func (h *safeFakeHost) Resume() error        { return nil }
func (h *safeFakeHost) CreateGain() GainNode { return &safeFakeGain{&safeFakeNode{}} }
func (h *safeFakeHost) CreateCompressor() CompressorNode {
	return &safeFakeCompressor{&safeFakeNode{}}
}
func (h *safeFakeHost) CreateSource(Buffer) SourceNode {
	s := &safeFakeSource{safeFakeNode: &safeFakeNode{}}
	h.mu.Lock()
	h.sources = append(h.sources, s)
	h.mu.Unlock()
	return s
}
func (h *safeFakeHost) Destination() Node                      { return h.dest }
func (h *safeFakeHost) DecodeAudioData([]byte) (Buffer, error) { return "buf", nil }

func TestSFXConcurrentPlayStopAndEndRaceFree(t *testing.T) {
	host := &safeFakeHost{dest: &safeFakeNode{}}
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	player.RegisterBuffer(game.AudioClip{ID: "shot"}, "shot")
	sfx := NewSFX(mixer, player, SFXConfig{MaxVoices: 4, MaxPerClip: 3})

	var wg sync.WaitGroup
	for g := 0; g < 6; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 60; i++ {
				v, err := sfx.Play(SFXRequest{
					Playback: game.AudioPlayback{Clip: "shot", Volume: 0.8},
					Priority: i % 3,
				})
				if err != nil {
					continue
				}
				if i%3 == 0 {
					v.Stop()
				}
			}
		}(g)
	}
	for g := 0; g < 2; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 120; i++ {
				host.mu.Lock()
				var src *safeFakeSource
				if n := len(host.sources); n > 0 {
					src = host.sources[(i*7)%n]
				}
				host.mu.Unlock()
				if src != nil {
					src.fire()
				}
			}
		}()
	}
	wg.Wait()

	host.mu.Lock()
	sources := append([]*safeFakeSource(nil), host.sources...)
	host.mu.Unlock()
	for _, src := range sources {
		src.fire()
	}
	if st := sfx.Stats(); st.Active != 0 {
		t.Fatalf("active voices after firing all sources = %d, want 0", st.Active)
	}
}

type occlusionFakeHost struct {
	*dspFakeHost
	sources []*dspFakeSource
}

func (h *occlusionFakeHost) CreateSource(b Buffer) SourceNode {
	s := h.dspFakeHost.CreateSource(b).(*dspFakeSource)
	h.sources = append(h.sources, s)
	return s
}

func TestSFXFinishResetsOcclusionFilterBeforeRecycle(t *testing.T) {
	host := &occlusionFakeHost{dspFakeHost: newDSPFakeHost()}
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	player.RegisterBuffer(game.AudioClip{ID: "shot"}, "shot")
	sfx := NewSFX(mixer, player, SFXConfig{})

	v1, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "shot", Position: &game.Vec3{X: 1}}})
	if err != nil {
		t.Fatal(err)
	}
	if err := v1.SetOcclusion(0.9); err != nil {
		t.Fatal(err)
	}
	// Natural end (not v1.Stop()): chain must restore gain -> panner and clear filterActive before reuse.
	if fn := host.sources[0].onEnded; fn != nil {
		host.sources[0].onEnded = nil
		fn()
	} else {
		t.Fatal("expected onEnded callback")
	}

	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "shot", Position: &game.Vec3{X: 2}}}); err != nil {
		t.Fatal(err)
	}
	if st := sfx.Stats(); st.Created != 1 {
		t.Fatalf("expected pooled chain reuse, created = %d", st.Created)
	}
	if len(sfx.freePan) != 0 {
		t.Fatalf("expected chain popped from pool")
	}
	v2 := sfx.voices[0]
	if v2.chain.filterActive {
		t.Fatal("natural finish leaked filterActive = true into pooled chain")
	}
	// Recycled filter must be disconnected and gain reconnected to panner -> bus, not bypassing filter into stale links.
	gain := v2.chain.gain.(*dspFakeGain).dspFakeNode
	panner := v2.chain.panner.(*dspFakePanner).dspFakeNode
	if len(gain.connectedTo) != 1 || gain.connectedTo[0] != panner {
		t.Fatalf("recycled occluded chain gain connected to %v, want [panner]", gain.connectedTo)
	}
}

type slowFallbackSource struct{ delay time.Duration }

func (s slowFallbackSource) Fallback(string, int) ([]float32, bool) {
	time.Sleep(s.delay)
	return []float32{0.1, -0.1}, true
}

func TestSFXLateAfterSlowLoadIsDropped(t *testing.T) {
	host := &spatialHost{fakeHost: newFakeHost()}
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	player.RegisterBuffer(game.AudioClip{ID: "now"}, "now")
	sfx := NewSFX(mixer, player, SFXConfig{MaxVoices: 1, Fallback: slowFallbackSource{delay: 120 * time.Millisecond}})
	live, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "now"}, Priority: 10})
	if err != nil {
		t.Fatal(err)
	}
	sourcesBefore := len(host.sources)
	_, err = sfx.Play(SFXRequest{
		Playback: game.AudioPlayback{Clip: "late"},
		Priority: 0,
		Asked:    time.Now(),
		MaxLate:  30 * time.Millisecond,
	})
	if !errors.Is(err, ErrVoiceLate) {
		t.Fatalf("err = %v, want ErrVoiceLate", err)
	}
	if !live.Active() {
		t.Fatal("the late cue stole the live voice")
	}
	if len(host.sources) != sourcesBefore {
		t.Fatal("a source was created for the late cue")
	}
	if st := sfx.Stats(); st.Dropped != 1 {
		t.Fatalf("dropped = %d, want exactly 1", st.Dropped)
	}
}

func TestSFXRecycledPannerResetsDistances(t *testing.T) {
	sfx, host, _ := newSFX(t, SFXConfig{}, "boom")
	pos := game.Vec3{X: 1}
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioAt(pos, game.AudioPlayback{Clip: "boom", RefDistance: 50, MaxDistance: 60})}); err != nil {
		t.Fatal(err)
	}
	host.sources[len(host.sources)-1].fire()
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioAt(pos, game.AudioPlayback{Clip: "boom"})}); err != nil {
		t.Fatal(err)
	}
	if len(host.panners) != 1 {
		t.Fatalf("panners created = %d, want the recycled one", len(host.panners))
	}
	p := host.panners[0]
	if p.ref != 1 || p.max != 10000 {
		t.Fatalf("recycled panner distances ref=%v max=%v, want fresh defaults 1/10000", p.ref, p.max)
	}
}
