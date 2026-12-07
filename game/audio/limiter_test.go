package audio_test

import (
	"math"
	"testing"

	"m31labs.dev/gosx/game"
	"m31labs.dev/gosx/game/audio"
	audiohost "m31labs.dev/gosx/game/audio/host"
)

func TestDefaultLimiterConfig(t *testing.T) {
	cfg := audio.DefaultLimiterConfig()
	if cfg.Threshold != -3 || cfg.Knee != 6 || cfg.Ratio != 12 || cfg.Attack != 0.002 || cfg.Release != 0.12 {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
	if err := audio.ValidateLimiterConfig(cfg); err != nil {
		t.Fatalf("default config invalid: %v", err)
	}
	norm, err := audio.NormalizeLimiterConfig(audio.LimiterConfig{})
	if err != nil {
		t.Fatalf("normalize zero config: %v", err)
	}
	if norm != cfg {
		t.Fatalf("normalize zero config = %+v, want %+v", norm, cfg)
	}
}

func TestValidateLimiterConfigRejectsOutOfBounds(t *testing.T) {
	base := audio.DefaultLimiterConfig()
	cases := []struct {
		name string
		edit func(*audio.LimiterConfig)
	}{
		{"threshold>0", func(c *audio.LimiterConfig) { c.Threshold = 1 }},
		{"threshold<-100", func(c *audio.LimiterConfig) { c.Threshold = -101 }},
		{"knee<0", func(c *audio.LimiterConfig) { c.Knee = -1 }},
		{"knee>40", func(c *audio.LimiterConfig) { c.Knee = 41 }},
		{"ratio<1", func(c *audio.LimiterConfig) { c.Ratio = 0.5 }},
		{"ratio>20", func(c *audio.LimiterConfig) { c.Ratio = 25 }},
		{"attack<0", func(c *audio.LimiterConfig) { c.Attack = -0.01 }},
		{"attack>1", func(c *audio.LimiterConfig) { c.Attack = 1.5 }},
		{"release<0", func(c *audio.LimiterConfig) { c.Release = -0.01 }},
		{"release>1", func(c *audio.LimiterConfig) { c.Release = 1.5 }},
		{"nan", func(c *audio.LimiterConfig) { c.Threshold = math.NaN() }},
		{"inf", func(c *audio.LimiterConfig) { c.Release = math.Inf(1) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := base
			tc.edit(&c)
			if err := audio.ValidateLimiterConfig(c); err == nil {
				t.Fatalf("expected error for %s (%+v)", tc.name, c)
			}
		})
	}
}

func TestMixerEnableLimiterWiresLocalBusGraph(t *testing.T) {
	host := audiohost.NewStubHost()
	m := audio.NewMixer(host)

	// NewBusGraph creates 1 master mastering compressor.
	if len(host.Compressors) != 1 {
		t.Fatalf("expected 1 initial compressor, got %d", len(host.Compressors))
	}

	if err := m.EnableLimiter(); err != nil {
		t.Fatalf("EnableLimiter: %v", err)
	}
	if len(host.Compressors) != 2 {
		t.Fatalf("expected master limiter compressor created, got %d compressors", len(host.Compressors))
	}
	lim := host.Compressors[1]
	want := audio.DefaultLimiterConfig()
	if lim.Threshold != want.Threshold || lim.Knee != want.Knee || lim.Ratio != want.Ratio || lim.Attack != want.Attack || lim.Release != want.Release {
		t.Fatalf("limiter params = %+v, want %+v", lim, want)
	}
	gotCfg, active := m.Bus(audio.MasterBus).Limiter()
	if !active || gotCfg != want {
		t.Fatalf("MasterBus.Limiter() = (%+v, %v), want (%+v, true)", gotCfg, active, want)
	}

	// Verify graph chain: master gain -> limiter -> mastering compressor -> destination.
	masterGain := m.Bus(audio.MasterBus).Input().(*audiohost.StubGain)
	if len(masterGain.Connected) != 1 || masterGain.Connected[0] != lim {
		t.Fatalf("master gain should connect to limiter, got %+v", masterGain.Connected)
	}
	if len(lim.Connected) != 1 || lim.Connected[0] != host.Compressors[0] {
		t.Fatalf("limiter should connect to mastering compressor, got %+v", lim.Connected)
	}

	// Updating parameters reuses the same compressor node instead of leaking.
	custom := audio.LimiterConfig{Threshold: -6, Knee: 3, Ratio: 16, Attack: 0.001, Release: 0.08}
	if err := m.EnableLimiter(custom); err != nil {
		t.Fatalf("update EnableLimiter: %v", err)
	}
	if len(host.Compressors) != 2 {
		t.Fatalf("updating limiter should reuse node, got %d compressors", len(host.Compressors))
	}
	if lim.Threshold != -6 || lim.Knee != 3 || lim.Ratio != 16 || lim.Attack != 0.001 || lim.Release != 0.08 {
		t.Fatalf("updated limiter params = %+v, want %+v", lim, custom)
	}

	// DisableLimiter bypasses the limiter cleanly back to the mastering compressor.
	if err := m.DisableLimiter(); err != nil {
		t.Fatalf("DisableLimiter: %v", err)
	}
	if _, active := m.Bus(audio.MasterBus).Limiter(); active {
		t.Fatalf("expected limiter inactive after DisableLimiter")
	}
	if len(masterGain.Connected) != 1 || masterGain.Connected[0] != host.Compressors[0] {
		t.Fatalf("master gain should reconnect directly to mastering compressor, got %+v", masterGain.Connected)
	}
}

func TestBusLimiterChainsAfterFilterAndSupportsSubBus(t *testing.T) {
	host := audiohost.NewStubHost()
	m := audio.NewMixer(host)

	if err := m.SetBusFilter(audio.SFXBus, audio.BiquadFilterConfig{
		Type:      audio.FilterLowpass,
		Frequency: 4200,
		Q:         0.7,
	}); err != nil {
		t.Fatalf("SetBusFilter: %v", err)
	}
	if err := m.SetBusLimiter(audio.SFXBus, audio.LimiterConfig{}); err != nil {
		t.Fatalf("SetBusLimiter: %v", err)
	}

	sfxGain := m.Bus(audio.SFXBus).Input().(*audiohost.StubGain)
	filter := host.Filters[0]
	lim := host.Compressors[1]
	masterGain := m.Bus(audio.MasterBus).Input()

	// Chain must be sfxGain -> filter -> limiter -> masterGain.
	if len(sfxGain.Connected) != 1 || sfxGain.Connected[0] != filter {
		t.Fatalf("sfx gain -> filter broken: %+v", sfxGain.Connected)
	}
	if len(filter.Connected) != 1 || filter.Connected[0] != lim {
		t.Fatalf("filter -> limiter broken: %+v", filter.Connected)
	}
	if len(lim.Connected) != 1 || lim.Connected[0] != masterGain {
		t.Fatalf("limiter -> master broken: %+v", lim.Connected)
	}

	// Clearing filter keeps limiter intact: sfxGain -> limiter -> masterGain.
	if err := m.ClearBusFilter(audio.SFXBus); err != nil {
		t.Fatalf("ClearBusFilter: %v", err)
	}
	if len(sfxGain.Connected) != 1 || sfxGain.Connected[0] != lim {
		t.Fatalf("sfx gain should connect to limiter after clearing filter: %+v", sfxGain.Connected)
	}
	if err := m.ClearBusLimiter(audio.SFXBus); err != nil {
		t.Fatalf("ClearBusLimiter: %v", err)
	}
	if len(sfxGain.Connected) != 1 || sfxGain.Connected[0] != masterGain {
		t.Fatalf("sfx gain should connect directly to master after clearing limiter: %+v", sfxGain.Connected)
	}
	if err := m.SetBusLimiter("nonexistent", audio.DefaultLimiterConfig()); err == nil {
		t.Fatalf("expected error for unknown bus")
	}
}

type fakeSharedLimiterBus struct {
	input    *audiohost.StubNode
	volume   float64
	muted    bool
	limiters []audio.LimiterConfig
	clears   int
}

func (b *fakeSharedLimiterBus) Input() audio.Node             { return b.input }
func (b *fakeSharedLimiterBus) Volume() float64               { return b.volume }
func (b *fakeSharedLimiterBus) SetVolume(v float64)           { b.volume = v }
func (b *fakeSharedLimiterBus) Muted() bool                   { return b.muted }
func (b *fakeSharedLimiterBus) SetMuted(m bool)               { b.muted = m }
func (b *fakeSharedLimiterBus) Duck(string, float64, float64) {}
func (b *fakeSharedLimiterBus) Unduck(string, float64)        {}
func (b *fakeSharedLimiterBus) SetLimiter(cfg audio.LimiterConfig) error {
	b.limiters = append(b.limiters, cfg)
	return nil
}
func (b *fakeSharedLimiterBus) ClearLimiter() error {
	b.clears++
	return nil
}

type fakeSharedLimiterHost struct {
	*audiohost.StubHost
	buses map[string]*fakeSharedLimiterBus
}

func (h *fakeSharedLimiterHost) MixerBus(id, parent string) (audio.MixerBus, bool) {
	if id == "" {
		id = audio.MasterBus
	}
	if h.buses == nil {
		h.buses = map[string]*fakeSharedLimiterBus{}
	}
	b, ok := h.buses[id]
	if !ok {
		b = &fakeSharedLimiterBus{input: &audiohost.StubNode{Name: id}, volume: 1}
		h.buses[id] = b
	}
	return b, true
}

func TestMixerLimiterDelegatesToSharedMixerBus(t *testing.T) {
	host := &fakeSharedLimiterHost{StubHost: audiohost.NewStubHost()}
	m := audio.NewMixer(host, game.AudioManifest{})

	if err := m.EnableLimiter(); err != nil {
		t.Fatalf("shared EnableLimiter: %v", err)
	}
	master := host.buses[audio.MasterBus]
	if len(master.limiters) != 1 || master.limiters[0] != audio.DefaultLimiterConfig() {
		t.Fatalf("shared master limiters = %+v", master.limiters)
	}
	cfg, active := m.Bus(audio.MasterBus).Limiter()
	if !active || cfg != audio.DefaultLimiterConfig() {
		t.Fatalf("shared Bus.Limiter() = (%+v, %v)", cfg, active)
	}
	if err := m.DisableLimiter(); err != nil {
		t.Fatalf("shared DisableLimiter: %v", err)
	}
	if master.clears != 1 {
		t.Fatalf("expected 1 ClearLimiter call on shared bus, got %d", master.clears)
	}
	if _, active := m.Bus(audio.MasterBus).Limiter(); active {
		t.Fatalf("expected shared bus limiter inactive after DisableLimiter")
	}
}
