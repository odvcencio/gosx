//go:build !js || !wasm

package audio

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
)

// constSource is a tiny fake: a constant buffer for ids in has, and a call log.
type constSource struct {
	mu    sync.Mutex
	has   map[string]bool
	calls map[string]int
	total int
}

func newConstSource(ids ...string) *constSource {
	c := &constSource{has: map[string]bool{}, calls: map[string]int{}}
	for _, id := range ids {
		c.has[id] = true
	}
	return c
}

func (c *constSource) Fallback(id string, rate int) ([]float32, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls[id]++
	c.total++
	if !c.has[id] {
		return nil, false
	}
	pcm := make([]float32, rate/100)
	for i := range pcm {
		pcm[i] = .25
	}
	return pcm, true
}

func (c *constSource) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.total
}

func newFallbackSFX(src FallbackSource) (*SFX, *audiohost.StubHost, *Mixer, *Player) {
	host := audiohost.NewStubHost()
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	return NewSFX(mixer, player, SFXConfig{Fallback: src}), host, mixer, player
}

func TestNewSFXDoesNotCallSource(t *testing.T) {
	src := newConstSource("hit")
	sfx, _, _ := newSFX(t, SFXConfig{Fallback: src}, "hit")
	if src.count() != 0 || sfx.fallback != nil || sfx.library != nil {
		t.Fatal("construction called the source")
	}
	for i := 0; i < 3; i++ {
		v, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "hit"}})
		if err != nil {
			t.Fatal(err)
		}
		v.Stop()
	}
	if src.count() != 0 || sfx.fallback != nil || sfx.library != nil {
		t.Fatal("decoded assets paid for fallback")
	}
}

func TestSFXNilSourceKeepsDefaultBehavior(t *testing.T) {
	sfx, _, _ := newSFX(t, SFXConfig{})
	if err := sfx.PrepareFallback("jump"); err != nil {
		t.Fatal(err)
	}
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "jump"}}); err == nil {
		t.Fatal("missing clip played without a source")
	}
	sfx.player.LoadManifest(game.AudioManifest{Clips: []game.AudioClip{{ID: "jump"}}})
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "jump"}}); !errors.Is(err, ErrNoLoader) {
		t.Fatalf("lost loader error: %v", err)
	}
	if sfx.fallback != nil || sfx.library != nil {
		t.Fatal("nil source allocated fallback data")
	}
}

func TestSFXFallbackLazyCache(t *testing.T) {
	src := newConstSource("jump", "hop")
	sfx, host, mixer, player := newFallbackSFX(src)
	play := func(pool *SFX, id string) Buffer {
		t.Helper()
		v, err := pool.Play(SFXRequest{Playback: game.AudioPlayback{Clip: game.AssetID(id)}})
		if err != nil {
			t.Fatal(err)
		}
		buffer := v.source.(*audiohost.StubSource).Buffer
		v.Stop()
		return buffer
	}
	jump := play(sfx, "jump")
	if src.count() != 1 || play(sfx, "jump") != jump || src.count() != 1 {
		t.Fatal("first miss or repeat did not cache")
	}
	if play(sfx, "hop") == jump || src.count() != 2 {
		t.Fatal("distinct ids shared a buffer")
	}
	host.SampleRateV = 44100
	changed := play(sfx, "jump")
	if changed == jump || changed.(*audiohost.PCMBuffer).SampleRate != 44100 || src.count() != 3 {
		t.Fatal("cache did not distinguish sample rate")
	}
	host.SampleRateV = 48000
	if play(sfx, "jump") != jump || src.count() != 3 {
		t.Fatal("returning to a cached rate called the source again")
	}
	if play(NewSFX(mixer, player, SFXConfig{Fallback: src}), "jump") == jump || src.count() != 4 {
		t.Fatal("cache was shared between pools")
	}
}

func TestSFXPrepareFallback(t *testing.T) {
	src := newConstSource("jump", "hop")
	sfx, _, _, _ := newFallbackSFX(src)
	if err := sfx.PrepareFallback(); err != nil || src.count() != 0 || sfx.fallback != nil {
		t.Fatal("empty warm-up called the source")
	}
	if err := sfx.PrepareFallback("jump", "hop", "jump"); err != nil {
		t.Fatal(err)
	}
	if src.count() != 2 || sfx.Stats().Active != 0 {
		t.Fatalf("warm-up: %d calls, %d active voices", src.count(), sfx.Stats().Active)
	}
	for _, id := range []game.AssetID{"jump", "hop"} {
		v, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: id}})
		if err != nil {
			t.Fatal(err)
		}
		v.Stop()
	}
	if src.count() != 2 {
		t.Fatal("play after warm-up called the source")
	}
}

func TestSFXFallbackSourceHasNothing(t *testing.T) {
	src := newConstSource()
	sfx, _, _, player := newFallbackSFX(src)
	req := SFXRequest{Playback: game.AudioPlayback{Clip: "nope"}}
	for i := 0; i < 2; i++ {
		if _, err := sfx.Play(req); err == nil {
			t.Fatal("unknown clip without placeholder must error")
		}
	}
	if src.count() != 1 {
		t.Fatalf("source called %d times, want 1 (negative cache)", src.count())
	}
	player.RegisterBuffer(game.AudioClip{ID: "nope"}, "real")
	v, err := sfx.Play(req)
	if err != nil || v.source.(*audiohost.StubSource).Buffer != "real" {
		t.Fatalf("registered asset not used: %v", err)
	}
}

func TestSFXFallbackConcurrentMissAndWarmup(t *testing.T) {
	src := newConstSource("jump", "hop")
	sfx, _, _, _ := newFallbackSFX(src)
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Go(func() {
			if err := sfx.PrepareFallback("jump"); err != nil {
				t.Error(err)
			}
		})
		wg.Go(func() {
			if _, buffer, err := sfx.sfxBuffer("jump"); err != nil || buffer == nil {
				t.Errorf("concurrent miss: buffer %v, error %v", buffer, err)
			}
		})
	}
	wg.Wait()
	if src.count() != 1 || len(sfx.fallback) != 1 {
		t.Fatalf("concurrent requests called the source %d times, cached %d sounds", src.count(), len(sfx.fallback))
	}
}

type emptySource struct{ calls int }

func (e *emptySource) Fallback(string, int) ([]float32, bool) {
	e.calls++
	return nil, true // ok with no samples: the host rejects the buffer
}

func TestSFXFallbackUploadErrorCached(t *testing.T) {
	src := &emptySource{}
	sfx, _, _, _ := newFallbackSFX(src)
	if err := sfx.PrepareFallback("jump"); err == nil {
		t.Fatal("empty PCM was accepted")
	}
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "jump"}}); err == nil || src.calls != 1 {
		t.Fatalf("cached error = %v, source calls = %d", err, src.calls)
	}
}

func TestSFXFallbackMissingThenLibraryAsset(t *testing.T) {
	fake := newConstSource("door_slam")
	sfx, _, mixer, player := newFallbackSFX(fake)
	req := SFXRequest{Playback: game.AudioPlayback{Clip: "door_slam", Bus: UIBus, Volume: .4, Rate: .9}, Priority: 3}
	v, err := sfx.Play(req)
	if err != nil {
		t.Fatal(err)
	}
	src := v.source.(*audiohost.StubSource)
	pcm, ok := src.Buffer.(*audiohost.PCMBuffer)
	if !ok || pcm.SampleRate != 48000 || len(pcm.Samples) != 480 {
		t.Fatalf("missing asset did not play the placeholder: %T", src.Buffer)
	}
	var energy float64
	for _, sample := range pcm.Samples {
		energy += float64(sample * sample)
	}
	if energy == 0 || !src.Started || src.Rate != .9 || src.Loop || v.priority != 3 || v.chain.gain.(*audiohost.StubGain).Gain != .4 {
		t.Fatal("placeholder was silent or bypassed playback controls")
	}
	if v.chain.dest != mixer.Bus(UIBus).Input() {
		t.Fatal("placeholder bypassed the requested bus")
	}
	lib := NewLibrary(player)
	ready := make(chan bool, 1)
	lib.Load(game.AudioClip{ID: "door_slam"}, func() ([]byte, error) { return []byte("real asset"), nil }, func(ok bool) { ready <- ok })
	if !<-ready {
		t.Fatal("real asset failed to load")
	}
	if !v.Active() || src.Buffer != pcm {
		t.Fatal("asset arrival interrupted the existing one-shot")
	}
	real, err := sfx.Play(req)
	if err != nil || string(real.source.(*audiohost.StubSource).Buffer.([]byte)) != "real asset" {
		t.Fatalf("subsequent play did not use the library asset: %v", err)
	}
	if fake.count() != 1 {
		t.Fatalf("asset replacement called the source %d times, want 1", fake.count())
	}
	sfx.StopAll()
}

type delayedLoader struct {
	release chan struct{}
	err     error
	calls   atomic.Int32
}

func (l *delayedLoader) Load(string) ([]byte, error) {
	l.calls.Add(1)
	<-l.release
	return []byte("decoded asset"), l.err
}

func waitLibrary(t *testing.T, lib *Library, id game.AssetID, failed bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if (!failed && lib.Loaded(id)) || (failed && lib.Failed(id)) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("background load did not finish")
		}
		time.Sleep(time.Millisecond)
	}
}

type failingDecodeHost struct{ *audiohost.StubHost }

func (*failingDecodeHost) DecodeAudioData([]byte) (Buffer, error) {
	return nil, errors.New("corrupt asset")
}

func TestSFXFallbackPendingAndFailedAssets(t *testing.T) {
	for _, mode := range []string{"pending", "fetch_failure", "decode_failure"} {
		t.Run(mode, func(t *testing.T) {
			var host Host = audiohost.NewStubHost()
			if mode == "decode_failure" {
				host = &failingDecodeHost{audiohost.NewStubHost()}
			}
			loader := &delayedLoader{release: make(chan struct{})}
			if mode == "fetch_failure" {
				loader.err = errors.New("missing asset")
			}
			mixer := NewMixer(host)
			player := NewPlayer(host, mixer.Graph(), loader)
			if err := player.LoadManifest(game.AudioManifest{Clips: []game.AudioClip{{ID: "coin_get", URI: "memory:coin", Volume: .6}}}); err != nil {
				t.Fatal(err)
			}
			sfx := NewSFX(mixer, player, SFXConfig{Fallback: newConstSource("coin_get")})
			req := SFXRequest{Playback: game.AudioPlayback{Clip: "coin_get"}}
			for i := 0; i < 3; i++ {
				v, err := sfx.Play(req)
				if err != nil {
					t.Fatal(err)
				}
				if _, ok := v.source.(*audiohost.StubSource).Buffer.(*audiohost.PCMBuffer); !ok || v.userVolume != .6 {
					t.Fatal("pending asset did not play placeholder with manifest defaults")
				}
				v.Stop()
			}
			close(loader.release)
			waitLibrary(t, sfx.library, "coin_get", mode != "pending")
			v, err := sfx.Play(req)
			if err != nil {
				t.Fatal(err)
			}
			_, placeholder := v.source.(*audiohost.StubSource).Buffer.(*audiohost.PCMBuffer)
			if placeholder != (mode != "pending") || loader.calls.Load() != 1 {
				t.Fatalf("placeholder %v, loader calls %d", placeholder, loader.calls.Load())
			}
			v.Stop()
		})
	}
	t.Log("pending/fetch failure/decode failure: placeholders; loads deduplicated")
}

func TestSFXFallbackLimitsAndSampleRate(t *testing.T) {
	host := audiohost.NewStubHost()
	host.SampleRateV = 44100
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	sfx := NewSFX(mixer, player, SFXConfig{MaxVoices: 1, MaxPerClip: 1, Fallback: newConstSource("jump", "pickup")})
	v, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "jump"}, Priority: 5})
	if err != nil {
		t.Fatal(err)
	}
	pcm := v.source.(*audiohost.StubSource).Buffer.(*audiohost.PCMBuffer)
	if pcm.SampleRate != 44100 || len(pcm.Samples) != 441 {
		t.Fatal("placeholder ignored host sample rate")
	}
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "jump"}, Priority: 4}); !errors.Is(err, ErrVoiceDropped) {
		t.Fatal("placeholder bypassed per-clip voice limits")
	}
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "pickup"}, Priority: 4}); !errors.Is(err, ErrVoiceDropped) {
		t.Fatal("placeholder bypassed total voice limits")
	}
	v.Stop()
}

func TestFallbackSelectionZeroAllocations(t *testing.T) {
	host := audiohost.NewStubHost()
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	sfx := NewSFX(mixer, player, SFXConfig{Fallback: newConstSource("door_slam", "zqx_alpha", "double-jump")})
	for _, id := range []game.AssetID{"door_slam", "zqx_alpha", "double-jump"} {
		allocs := testing.AllocsPerRun(100, func() {
			_, buffer, err := sfx.sfxBuffer(id)
			if err != nil || buffer == nil {
				panic("missing cached buffer")
			}
		})
		if allocs != 0 {
			t.Fatalf("fallback selection for %s: %.0f allocations, want 0", id, allocs)
		}
	}
	t.Log("cached fallback selection: 0 allocations per call")
}

func TestSFXCachedPlayAllocations(t *testing.T) {
	for _, asset := range []bool{false, true} {
		host := audiohost.NewStubHost()
		mixer := NewMixer(host)
		player := NewPlayer(host, mixer.Graph(), nil)
		if asset {
			player.RegisterBuffer(game.AudioClip{ID: "door_slam"}, "real asset")
		}
		sfx := NewSFX(mixer, player, SFXConfig{Fallback: newConstSource("door_slam")})
		req := SFXRequest{Playback: game.AudioPlayback{Clip: "door_slam"}}
		allocs := testing.AllocsPerRun(100, func() {
			v, err := sfx.Play(req)
			if err != nil {
				panic(err)
			}
			v.Stop()
		})
		if allocs > 6 {
			t.Fatalf("cached Play (asset=%v): %.0f allocations, want at most 6", asset, allocs)
		}
		t.Logf("cached Play (asset=%v): %.0f allocations", asset, allocs)
	}
}

func BenchmarkFallbackSelection(b *testing.B) {
	host := audiohost.NewStubHost()
	mixer := NewMixer(host)
	sfx := NewSFX(mixer, NewPlayer(host, mixer.Graph(), nil), SFXConfig{Fallback: newConstSource("door_slam")})
	if err := sfx.PrepareFallback("door_slam"); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	for b.Loop() {
		if _, _, err := sfx.sfxBuffer("door_slam"); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSFXPlayFallback(b *testing.B) {
	benchmarkSFXPlay(b, false)
}

func BenchmarkSFXPlayAsset(b *testing.B) {
	benchmarkSFXPlay(b, true)
}

func benchmarkSFXPlay(b *testing.B, asset bool) {
	host := audiohost.NewStubHost()
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	if asset {
		player.RegisterBuffer(game.AudioClip{ID: "door_slam"}, "real asset")
	}
	sfx := NewSFX(mixer, player, SFXConfig{Fallback: newConstSource("door_slam")})
	req := SFXRequest{Playback: game.AudioPlayback{Clip: "door_slam"}}
	v, _ := sfx.Play(req)
	v.Stop()
	b.ReportAllocs()
	for b.Loop() {
		v, err := sfx.Play(req)
		if err != nil {
			b.Fatal(err)
		}
		v.Stop()
	}
}
