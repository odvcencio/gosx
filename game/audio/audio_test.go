package audio

import (
	"errors"
	"testing"

	"m31labs.dev/gosx/game"
)

// fakeNode/fakeGain/fakeCompressor/fakeSource/fakeHost implement Host purely
// in memory, so BusGraph and Player's wiring and bookkeeping are testable
// without a browser.

type fakeNode struct {
	name        string
	connectedTo []*fakeNode
	disconnects int
}

func (n *fakeNode) Connect(dst Node) {
	if raw, ok := dst.(interface{ raw() *fakeNode }); ok {
		n.connectedTo = append(n.connectedTo, raw.raw())
	}
}
func (n *fakeNode) Disconnect()    { n.disconnects++ }
func (n *fakeNode) raw() *fakeNode { return n }

type fakeGain struct {
	*fakeNode
	gain float64
}

func (g *fakeGain) SetGain(value float64) { g.gain = value }

type fakeCompressor struct {
	*fakeNode
	threshold, ratio, attack, release float64
}

func (c *fakeCompressor) Configure(threshold, ratio, attack, release float64) {
	c.threshold, c.ratio, c.attack, c.release = threshold, ratio, attack, release
}

type fakeSource struct {
	*fakeNode
	buffer  Buffer
	loop    bool
	rate    float64
	started []float64
	stopped []float64
	onEnded func()
}

func (s *fakeSource) SetLoop(loop bool)            { s.loop = loop }
func (s *fakeSource) SetPlaybackRate(rate float64) { s.rate = rate }
func (s *fakeSource) Start(at float64)             { s.started = append(s.started, at) }
func (s *fakeSource) Stop(at float64) {
	s.stopped = append(s.stopped, at)
	if s.onEnded != nil {
		fn := s.onEnded
		s.onEnded = nil
		fn()
	}
}
func (s *fakeSource) OnEnded(fn func()) { s.onEnded = fn }

// fire simulates the buffer reaching its natural end.
func (s *fakeSource) fire() {
	if s.onEnded != nil {
		fn := s.onEnded
		s.onEnded = nil
		fn()
	}
}

type fakeHost struct {
	now         float64
	state       string
	resumeCalls int
	resumeErr   error
	decodeErr   error
	nodes       int
	lastSource  *fakeSource
	destination *fakeNode
}

func newFakeHost() *fakeHost {
	return &fakeHost{state: "suspended", destination: &fakeNode{name: "destination"}}
}

func (h *fakeHost) CurrentTime() float64 { return h.now }
func (h *fakeHost) State() string        { return h.state }
func (h *fakeHost) Resume() error {
	h.resumeCalls++
	if h.resumeErr != nil {
		return h.resumeErr
	}
	h.state = "running"
	return nil
}
func (h *fakeHost) CreateGain() GainNode {
	h.nodes++
	return &fakeGain{fakeNode: &fakeNode{name: "gain"}, gain: 1}
}
func (h *fakeHost) CreateCompressor() CompressorNode {
	h.nodes++
	return &fakeCompressor{fakeNode: &fakeNode{name: "compressor"}}
}
func (h *fakeHost) CreateSource(buffer Buffer) SourceNode {
	h.nodes++
	s := &fakeSource{fakeNode: &fakeNode{name: "source"}, buffer: buffer, rate: 1}
	h.lastSource = s
	return s
}
func (h *fakeHost) Destination() Node { return h.destination }
func (h *fakeHost) DecodeAudioData(data []byte) (Buffer, error) {
	if h.decodeErr != nil {
		return nil, h.decodeErr
	}
	return string(data), nil
}

func TestBusGraphConnectsMasterThroughCompressorToDestination(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{MasterVolume: 0.8})
	master := graph.Master().(*fakeGain)
	if master.gain != 0.8 {
		t.Fatalf("master gain = %v, want 0.8", master.gain)
	}
	if len(master.connectedTo) != 1 {
		t.Fatalf("master connections = %d, want 1 (compressor)", len(master.connectedTo))
	}
}

func TestBusGraphChildBusConnectsToParentBus(t *testing.T) {
	host := newFakeHost()
	manifest := game.AudioManifest{
		Buses: []game.AudioBus{
			{ID: "music", Volume: 0.5},
			{ID: "music.layer", Parent: "music", Volume: 0.9},
		},
	}
	graph := NewBusGraph(host, manifest)
	music := graph.Bus("music")
	layer := graph.Bus("music.layer")
	if music == nil || layer == nil {
		t.Fatal("expected both buses to exist")
	}
	if music.Volume() != 0.5 {
		t.Fatalf("music volume = %v, want 0.5", music.Volume())
	}
	layerGain := layer.gain.(*fakeGain)
	if len(layerGain.connectedTo) != 1 || layerGain.connectedTo[0] != music.gain.(*fakeGain).fakeNode {
		t.Fatalf("expected music.layer to connect directly to music's gain node")
	}
}

func TestBusGraphUnknownParentFallsBackToMaster(t *testing.T) {
	host := newFakeHost()
	manifest := game.AudioManifest{Buses: []game.AudioBus{{ID: "sfx", Parent: "does-not-exist"}}}
	graph := NewBusGraph(host, manifest)
	sfx := graph.Bus("sfx")
	sfxGain := sfx.gain.(*fakeGain)
	masterNode := graph.Master().(*fakeGain).fakeNode
	if len(sfxGain.connectedTo) != 1 || sfxGain.connectedTo[0] != masterNode {
		t.Fatal("expected sfx to fall back to connecting to master")
	}
}

func TestBusSetVolumeAndSetMutedInteract(t *testing.T) {
	host := newFakeHost()
	manifest := game.AudioManifest{Buses: []game.AudioBus{{ID: "sfx", Volume: 0.6}}}
	graph := NewBusGraph(host, manifest)
	bus := graph.Bus("sfx")
	gain := bus.gain.(*fakeGain)
	if gain.gain != 0.6 {
		t.Fatalf("initial gain = %v, want 0.6", gain.gain)
	}
	bus.SetMuted(true)
	if gain.gain != 0 {
		t.Fatalf("muted gain = %v, want 0", gain.gain)
	}
	bus.SetVolume(0.9)
	if gain.gain != 0 {
		t.Fatalf("gain while still muted = %v, want 0", gain.gain)
	}
	bus.SetMuted(false)
	if gain.gain != 0.9 {
		t.Fatalf("unmuted gain = %v, want 0.9 (remembered volume)", gain.gain)
	}
}

type countingLoader struct{ requests int }

func (l *countingLoader) Load(string) ([]byte, error) {
	l.requests++
	return []byte("clip-bytes"), nil
}

func TestPlayerLoadManifestPreloadsAndDecodesOnce(t *testing.T) {
	loader := &countingLoader{}
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	player := NewPlayer(host, graph, loader)

	manifest := game.AudioManifest{Clips: []game.AudioClip{
		{ID: "boom", URI: "/boom.ogg", Preload: true},
	}}
	if err := player.LoadManifest(manifest); err != nil {
		t.Fatalf("LoadManifest: %v", err)
	}
	if loader.requests != 1 {
		t.Fatalf("requests = %d, want 1", loader.requests)
	}

	if _, err := player.Play(game.AudioPlayback{Clip: "boom"}); err != nil {
		t.Fatalf("Play: %v", err)
	}
	if loader.requests != 1 {
		t.Fatalf("requests after Play = %d, want 1 (buffer should be cached)", loader.requests)
	}
}

func TestPlayerPlayUnknownClipErrors(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	player := NewPlayer(host, graph, HTTPLoader{})
	if _, err := player.Play(game.AudioPlayback{Clip: "missing"}); err == nil {
		t.Fatal("expected an error for an unregistered clip")
	}
}

func TestPlayerPlayWithoutLoaderErrorsGracefully(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	player := NewPlayer(host, graph, nil)
	// Register the clip without a decoded buffer: ensureBuffer must then
	// fall through to the (nil) loader and report ErrNoLoader instead of
	// panicking.
	player.clips["needs-loader"] = game.AudioClip{ID: "needs-loader", URI: "http://example.invalid/clip.wav"}
	if _, err := player.Play(game.AudioPlayback{Clip: "needs-loader"}); !errors.Is(err, ErrNoLoader) {
		t.Fatalf("Play err = %v, want ErrNoLoader", err)
	}
}

func TestPlayerPlayConnectsThroughNamedBus(t *testing.T) {
	host := newFakeHost()
	manifest := game.AudioManifest{Buses: []game.AudioBus{{ID: "sfx", Volume: 1}}}
	graph := NewBusGraph(host, manifest)
	player := NewPlayer(host, graph, nil)
	player.RegisterBuffer(game.AudioClip{ID: "hit", Bus: "sfx"}, "decoded-hit")

	handle, err := player.Play(game.AudioPlayback{Clip: "hit"})
	if err != nil {
		t.Fatalf("Play: %v", err)
	}
	if handle == "" {
		t.Fatal("expected a non-empty handle")
	}
	if host.lastSource.buffer != "decoded-hit" {
		t.Fatalf("source buffer = %v, want decoded-hit", host.lastSource.buffer)
	}
	if len(host.lastSource.started) != 1 {
		t.Fatalf("expected Start to be called once, got %d", len(host.lastSource.started))
	}
	if player.Playing() != 1 {
		t.Fatalf("Playing() = %d, want 1", player.Playing())
	}
}

func TestPlayerVoiceCleansUpOnEnded(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	player := NewPlayer(host, graph, nil)
	player.RegisterBuffer(game.AudioClip{ID: "hit"}, "buf")
	if _, err := player.Play(game.AudioPlayback{Clip: "hit"}); err != nil {
		t.Fatalf("Play: %v", err)
	}
	if player.Playing() != 1 {
		t.Fatalf("Playing() before end = %d, want 1", player.Playing())
	}
	host.lastSource.fire()
	if player.Playing() != 0 {
		t.Fatalf("Playing() after natural end = %d, want 0", player.Playing())
	}
	if host.lastSource.disconnects == 0 {
		t.Fatal("expected the source to disconnect on end")
	}
}

func TestPlayerStopEndsVoiceAndRemovesIt(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	player := NewPlayer(host, graph, nil)
	player.RegisterBuffer(game.AudioClip{ID: "hit"}, "buf")
	handle, _ := player.Play(game.AudioPlayback{Clip: "hit"})
	player.Stop(handle)
	if player.Playing() != 0 {
		t.Fatalf("Playing() after Stop = %d, want 0", player.Playing())
	}
	if len(host.lastSource.stopped) != 1 {
		t.Fatalf("expected Stop to be called on the source once, got %d", len(host.lastSource.stopped))
	}
}

func TestPlayerStopAllStopsEveryVoice(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	player := NewPlayer(host, graph, nil)
	player.RegisterBuffer(game.AudioClip{ID: "hit"}, "buf")
	for i := 0; i < 3; i++ {
		if _, err := player.Play(game.AudioPlayback{Clip: "hit"}); err != nil {
			t.Fatalf("Play %d: %v", i, err)
		}
	}
	if player.Playing() != 3 {
		t.Fatalf("Playing() = %d, want 3", player.Playing())
	}
	player.StopAll()
	if player.Playing() != 0 {
		t.Fatalf("Playing() after StopAll = %d, want 0", player.Playing())
	}
}

func TestPlayerUnlockResumesOnlyWhenSuspended(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	player := NewPlayer(host, graph, nil)

	if err := player.Unlock(); err != nil {
		t.Fatalf("Unlock: %v", err)
	}
	if host.resumeCalls != 1 {
		t.Fatalf("resumeCalls = %d, want 1", host.resumeCalls)
	}
	// Already running: Unlock must not call Resume again.
	if err := player.Unlock(); err != nil {
		t.Fatalf("second Unlock: %v", err)
	}
	if host.resumeCalls != 1 {
		t.Fatalf("resumeCalls after second Unlock = %d, want 1", host.resumeCalls)
	}
}

func TestPlaybackVolumeAndRateFallBackToClipDefaults(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	player := NewPlayer(host, graph, nil)
	player.RegisterBuffer(game.AudioClip{ID: "hit", Volume: 0.4, Rate: 1.5}, "buf")

	if _, err := player.Play(game.AudioPlayback{Clip: "hit"}); err != nil {
		t.Fatalf("Play: %v", err)
	}
	if host.lastSource.rate != 1.5 {
		t.Fatalf("rate = %v, want 1.5 from clip default", host.lastSource.rate)
	}

	if _, err := player.Play(game.AudioPlayback{Clip: "hit", Rate: 2}); err != nil {
		t.Fatalf("Play with explicit rate: %v", err)
	}
	if host.lastSource.rate != 2 {
		t.Fatalf("rate = %v, want 2 (playback override)", host.lastSource.rate)
	}
}

type fakeParam struct {
	events     []string
	target, at float64
}

func (p *fakeParam) SetAt(v, at float64) error { p.events = append(p.events, "set"); return nil }
func (p *fakeParam) LinearRamp(v, at float64) error {
	p.events = append(p.events, "ramp")
	p.target, p.at = v, at
	return nil
}
func (p *fakeParam) ExponentialRamp(v, at float64) error { return nil }
func (p *fakeParam) HoldAt(at float64) error             { p.events = append(p.events, "hold"); return nil }

type fakeAutomatedGain struct {
	*fakeGain
	param *fakeParam
}

func (g *fakeAutomatedGain) Gain() Parameter { return g.param }

type fakeAutomatingHost struct {
	*fakeHost
	gains []*fakeAutomatedGain
}

func (h *fakeAutomatingHost) CreateGain() GainNode {
	g := &fakeAutomatedGain{fakeGain: h.fakeHost.CreateGain().(*fakeGain), param: &fakeParam{}}
	h.gains = append(h.gains, g)
	return g
}

func TestFadeOutRampsToSilenceThenStops(t *testing.T) {
	host := &fakeAutomatingHost{fakeHost: newFakeHost()}
	host.now = 10
	p := NewPlayer(host, NewBusGraph(host, game.AudioManifest{}), nil)
	p.RegisterBuffer(game.AudioClip{ID: "band"}, "band")
	h, err := p.Play(game.AudioPlayback{Clip: "band", Volume: .8})
	if err != nil {
		t.Fatal(err)
	}
	src := host.lastSource
	p.FadeOut(h, .35)
	g := host.gains[len(host.gains)-1]
	if len(g.param.events) != 2 || g.param.events[0] != "hold" || g.param.events[1] != "ramp" || g.param.target != 0 || g.param.at != 10.35 {
		t.Fatalf("fade: events %v target %v at %v, want hold then a ramp to 0 at 10.35", g.param.events, g.param.target, g.param.at)
	}
	if len(src.stopped) != 1 || src.stopped[0] != 10.35 {
		t.Fatalf("stop times %v, want one stop when the fade ends at 10.35", src.stopped)
	}
	if p.Playing() != 0 {
		t.Fatalf("%d voices still playing", p.Playing())
	}
	p.FadeOut(h, .35) // finished: no-op
}

func TestFadeOutWithoutAutomationStopsAtOnce(t *testing.T) {
	host := newFakeHost()
	host.now = 4
	p := NewPlayer(host, NewBusGraph(host, game.AudioManifest{}), nil)
	p.RegisterBuffer(game.AudioClip{ID: "band"}, "band")
	h, _ := p.Play(game.AudioPlayback{Clip: "band"})
	src := host.lastSource
	p.FadeOut(h, .35)
	if len(src.stopped) != 1 || src.stopped[0] != 4 {
		t.Fatalf("stop times %v, want an immediate stop at 4", src.stopped)
	}
}

func TestPlayerExplicitHandleCollisionRejected(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	player := NewPlayer(host, graph, nil)
	player.RegisterBuffer(game.AudioClip{ID: "hit"}, "buf")
	first, err := player.Play(game.AudioPlayback{Clip: "hit", Handle: "voice-1"})
	if err != nil || first != "voice-1" {
		t.Fatalf("first Play = %q, %v", first, err)
	}
	if _, err := player.Play(game.AudioPlayback{Clip: "hit", Handle: "voice-1"}); err == nil {
		t.Fatal("second Play with the same explicit handle accepted")
	}
	if player.Playing() != 1 {
		t.Fatalf("Playing() = %d, want the original voice only", player.Playing())
	}
	// A generated handle must skip the claimed "voice-1" name.
	second, err := player.Play(game.AudioPlayback{Clip: "hit"})
	if err != nil {
		t.Fatal(err)
	}
	if second == "voice-1" {
		t.Fatalf("generated handle collided with the explicit one: %q", second)
	}
	if player.Playing() != 2 {
		t.Fatalf("Playing() = %d, want 2", player.Playing())
	}
	player.Stop("voice-1")
	if player.Playing() != 1 {
		t.Fatalf("Playing() after stopping the first = %d, want 1", player.Playing())
	}
	player.Stop(second)
	if player.Playing() != 0 {
		t.Fatalf("Playing() after stopping both = %d, want 0", player.Playing())
	}
}

type uriLoader struct {
	data     map[string][]byte
	requests []string
	block    map[string]chan struct{}
	started  chan string
}

func (l *uriLoader) Load(uri string) ([]byte, error) {
	l.requests = append(l.requests, uri)
	if l.started != nil {
		l.started <- uri
	}
	if ch := l.block[uri]; ch != nil {
		<-ch
	}
	return l.data[uri], nil
}

func TestPlayerReloadedManifestUsesNewURI(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	loader := &uriLoader{data: map[string][]byte{"a.wav": []byte("A"), "b.wav": []byte("B")}}
	player := NewPlayer(host, graph, loader)
	clip := func(uri string) game.AudioManifest {
		return game.AudioManifest{Clips: []game.AudioClip{{ID: "intro", URI: uri, Preload: true}}}
	}
	if err := player.LoadManifest(clip("a.wav")); err != nil {
		t.Fatal(err)
	}
	if err := player.LoadManifest(clip("b.wav")); err != nil {
		t.Fatal(err)
	}
	if _, err := player.Play(game.AudioPlayback{Clip: "intro"}); err != nil {
		t.Fatal(err)
	}
	if host.lastSource.buffer != "B" {
		t.Fatalf("played buffer = %v, want the b.wav decode", host.lastSource.buffer)
	}
}

func TestPlayerStaleDecodeDoesNotOverwriteNewerRegistration(t *testing.T) {
	host := newFakeHost()
	graph := NewBusGraph(host, game.AudioManifest{})
	release := make(chan struct{})
	loader := &uriLoader{
		data:    map[string][]byte{"a.wav": []byte("A"), "b.wav": []byte("B")},
		block:   map[string]chan struct{}{"a.wav": release},
		started: make(chan string, 4),
	}
	player := NewPlayer(host, graph, loader)
	clip := func(uri string) game.AudioManifest {
		return game.AudioManifest{Clips: []game.AudioClip{{ID: "intro", URI: uri, Preload: true}}}
	}
	old := make(chan error, 1)
	go func() { old <- player.LoadManifest(clip("a.wav")) }()
	if uri := <-loader.started; uri != "a.wav" {
		t.Fatalf("first load = %q, want a.wav in flight", uri)
	}
	if err := player.LoadManifest(clip("b.wav")); err != nil {
		t.Fatal(err)
	}
	close(release) // the stale a.wav decode finishes last
	if err := <-old; err != nil {
		t.Fatal(err)
	}
	if _, err := player.Play(game.AudioPlayback{Clip: "intro"}); err != nil {
		t.Fatal(err)
	}
	if host.lastSource.buffer != "B" {
		t.Fatalf("played buffer = %v, want the newer b.wav decode", host.lastSource.buffer)
	}
}
