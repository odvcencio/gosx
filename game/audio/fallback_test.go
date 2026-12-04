//go:build !js || !wasm

package audio

import (
	"errors"
	"math"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
	"m31labs.dev/gosx/game/audio/synth"
)

// These hook-based tests must remain sequential; concurrent cache requests use
// an atomic counter and finish before the hook is restored.
func countFallbackRenders(t *testing.T) *atomic.Int32 {
	t.Helper()
	var count atomic.Int32
	original := renderFallback
	renderFallback = func(recipe synth.Recipe, pitch float64, rate int) ([]float32, error) {
		count.Add(1)
		return original(recipe, pitch, rate)
	}
	t.Cleanup(func() { renderFallback = original })
	return &count
}

func TestNewSFXRendersNothing(t *testing.T) {
	renders := countFallbackRenders(t)
	sfx, _, _ := newSFX(t, SFXConfig{}, "hit")
	if renders.Load() != 0 || sfx.fallback != nil || sfx.library != nil {
		t.Fatal("construction prepared fallback data")
	}
	for i := 0; i < 3; i++ {
		v, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "hit"}})
		if err != nil {
			t.Fatal(err)
		}
		v.Stop()
	}
	if renders.Load() != 0 || sfx.fallback != nil || sfx.library != nil {
		t.Fatal("decoded assets paid for fallback")
	}
	t.Log("NewSFX and decoded asset plays: 0 renders, no fallback cache or library")
}

func TestSFXFallbackLazyCache(t *testing.T) {
	renders := countFallbackRenders(t)
	host := audiohost.NewStubHost()
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	sfx := NewSFX(mixer, player, SFXConfig{})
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
	if renders.Load() != 1 {
		t.Fatalf("first miss rendered %d sounds, want 1", renders.Load())
	}
	if play(sfx, "jump") != jump || play(sfx, "hop") != jump || renders.Load() != 1 {
		t.Fatal("repeated plays or matching resolver results missed the cache")
	}
	double := play(sfx, "double_jump")
	if double == jump || play(sfx, "double-jump") != double || renders.Load() != 2 {
		t.Fatal("cache did not distinguish pitch or reuse normalized alias")
	}
	host.SampleRateV = 44100
	changedRate := play(sfx, "jump")
	if changedRate == jump || changedRate.(*audiohost.PCMBuffer).SampleRate != 44100 || renders.Load() != 3 {
		t.Fatal("cache did not distinguish sample rate")
	}
	host.SampleRateV = 48000
	if play(sfx, "jump") != jump || renders.Load() != 3 {
		t.Fatal("returning to a cached sample rate rendered again")
	}
	other := NewSFX(mixer, player, SFXConfig{})
	if play(other, "jump") == jump || renders.Load() != 4 {
		t.Fatal("fallback cache was shared between pools")
	}
	t.Log("first miss: 1 render; repeat/alias: cache hit; pitch/rate/pool: distinct buffers")
}

func TestSFXPrepareFallback(t *testing.T) {
	renders := countFallbackRenders(t)
	sfx, _, _ := newSFX(t, SFXConfig{})
	if err := sfx.PrepareFallback(); err != nil || renders.Load() != 0 || sfx.fallback != nil {
		t.Fatal("empty warm-up prepared sounds")
	}
	if err := sfx.PrepareFallback("jump", "hop", "double-jump", "jump"); err != nil {
		t.Fatal(err)
	}
	if renders.Load() != 2 || sfx.Stats().Active != 0 {
		t.Fatalf("warm-up: %d renders, %d active voices", renders.Load(), sfx.Stats().Active)
	}
	for _, id := range []game.AssetID{"jump", "double_jump", "hop"} {
		v, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: id}})
		if err != nil {
			t.Fatal(err)
		}
		v.Stop()
	}
	if err := sfx.PrepareFallback("double_jump"); err != nil || renders.Load() != 2 {
		t.Fatal("play or repeated warm-up rendered a prepared sound")
	}
	t.Log("PrepareFallback: 2 distinct sounds rendered before Play; later plays: 0 renders")
}

func TestSFXFallbackConcurrentMissAndWarmup(t *testing.T) {
	renders := countFallbackRenders(t)
	sfx, _, _ := newSFX(t, SFXConfig{})
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Go(func() {
			if err := sfx.PrepareFallback("jump"); err != nil {
				t.Error(err)
			}
		})
		wg.Go(func() {
			if _, buffer, err := sfx.sfxBuffer("hop"); err != nil || buffer == nil {
				t.Errorf("concurrent miss: buffer %v, error %v", buffer, err)
			}
		})
	}
	wg.Wait()
	if renders.Load() != 1 || len(sfx.fallback) != 1 {
		t.Fatalf("concurrent requests rendered %d times, cached %d sounds", renders.Load(), len(sfx.fallback))
	}
}

func TestSFXFallbackRenderError(t *testing.T) {
	original := renderFallback
	t.Cleanup(func() { renderFallback = original })
	want := errors.New("render failed")
	renders := 0
	renderFallback = func(synth.Recipe, float64, int) ([]float32, error) {
		renders++
		return nil, want
	}
	sfx, _, _ := newSFX(t, SFXConfig{})
	if err := sfx.PrepareFallback("jump"); !errors.Is(err, want) {
		t.Fatalf("warm-up error = %v, want %v", err, want)
	}
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "jump"}}); !errors.Is(err, want) || renders != 1 {
		t.Fatalf("cached error = %v, renders = %d", err, renders)
	}
}

func TestSFXFallbackMissingThenLibraryAsset(t *testing.T) {
	renders := countFallbackRenders(t)
	host := audiohost.NewStubHost()
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	sfx := NewSFX(mixer, player, SFXConfig{})
	req := SFXRequest{Playback: game.AudioPlayback{Clip: "door_slam", Bus: UIBus, Volume: .4, Rate: .9}, Priority: 3}
	v, err := sfx.Play(req)
	if err != nil {
		t.Fatal(err)
	}
	src := v.source.(*audiohost.StubSource)
	pcm, ok := src.Buffer.(*audiohost.PCMBuffer)
	if !ok || pcm.SampleRate != 48000 || len(pcm.Samples) != 6240 {
		t.Fatalf("missing asset did not play the hit recipe: %T", src.Buffer)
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
	if renders.Load() != 1 {
		t.Fatalf("asset replacement rendered %d sounds, want 1", renders.Load())
	}
	sfx.StopAll()
	t.Log("missing id: non-silent placeholder on ui bus; Library completion: next play uses real asset")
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
			sfx := NewSFX(mixer, player, SFXConfig{})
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

func TestSFXDisableFallbackRendersNothing(t *testing.T) {
	renders := countFallbackRenders(t)
	sfx, _, _ := newSFX(t, SFXConfig{DisableFallback: true})
	if err := sfx.PrepareFallback("jump", "explosion"); err != nil {
		t.Fatal(err)
	}
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "jump"}}); err == nil {
		t.Fatal("disabled fallback played a missing asset")
	}
	sfx.player.LoadManifest(game.AudioManifest{Clips: []game.AudioClip{{ID: "jump"}}})
	if _, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "jump"}}); !errors.Is(err, ErrNoLoader) {
		t.Fatalf("disabled fallback lost loader error: %v", err)
	}
	if renders.Load() != 0 || sfx.fallback != nil || sfx.library != nil {
		t.Fatal("disabled fallback rendered or allocated fallback data")
	}
	t.Log("DisableFallback construction, warm-up, missing and failed plays: 0 renders; original errors")
}

func TestSFXFallbackLimitsAndSampleRate(t *testing.T) {
	host := audiohost.NewStubHost()
	host.SampleRateV = 44100
	mixer := NewMixer(host)
	player := NewPlayer(host, mixer.Graph(), nil)
	sfx := NewSFX(mixer, player, SFXConfig{MaxVoices: 1, MaxPerClip: 1})
	v, err := sfx.Play(SFXRequest{Playback: game.AudioPlayback{Clip: "jump"}, Priority: 5})
	if err != nil {
		t.Fatal(err)
	}
	pcm := v.source.(*audiohost.StubSource).Buffer.(*audiohost.PCMBuffer)
	if pcm.SampleRate != 44100 || len(pcm.Samples) != int(math.Round(.12*44100)) {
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
	sfx := NewSFX(mixer, player, SFXConfig{})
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
		sfx := NewSFX(mixer, player, SFXConfig{})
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
	sfx := NewSFX(mixer, NewPlayer(host, mixer.Graph(), nil), SFXConfig{})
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
	sfx := NewSFX(mixer, player, SFXConfig{})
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
