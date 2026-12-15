package audio

import (
	"errors"
	"math"
	"sync"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
)

// Bus is one named mixer bus. Its audible gain is volume * duck, or 0 while
// muted, so SetVolume, SetMuted and Duck can be called independently without
// one clobbering another. On a host with a shared mixer the bus is the page
// mixer's bus, and its state lives there.
type Bus struct {
	id            string
	host          Host
	gain          GainNode // local buses only
	parent        Node     // local buses only
	graph         *BusGraph
	shared        MixerBus // set when the page mixer owns the bus
	filter        BiquadFilterNode
	filterActive  bool
	limiter       CompressorNode
	limiterActive bool
	limiterConfig LimiterConfig
	reverbSend    GainNode
	wetGain       GainNode
	volume        float64
	muted         bool
	ducks         map[string]float64
}

// ID returns the bus's manifest ID.
func (b *Bus) ID() string { return b.id }

// Input is the node sources connect to.
func (b *Bus) Input() Node {
	if b.shared != nil {
		return b.shared.Input()
	}
	return b.gain
}

// SetVolume changes the bus's volume in [0,1]. It has no audible effect
// while the bus is muted, but is remembered for when SetMuted(false) runs.
func (b *Bus) SetVolume(volume float64) {
	if b == nil {
		return
	}
	volume = clamp01(volume)
	if b.shared != nil {
		b.shared.SetVolume(volume)
		return
	}
	b.volume = volume
	b.apply(0)
}

// SetMuted mutes or unmutes the bus without discarding its volume.
func (b *Bus) SetMuted(muted bool) {
	if b == nil {
		return
	}
	if b.shared != nil {
		b.shared.SetMuted(muted)
		return
	}
	b.muted = muted
	b.apply(0)
}

// Duck lowers the bus to the linear factor amount in [0,1] over seconds, for
// example to make room for a voice line. key names the caller: the lowest
// active factor wins, and Unduck(key) removes only that caller's duck.
func (b *Bus) Duck(key string, amount, seconds float64) {
	if b == nil {
		return
	}
	amount = clamp01(amount)
	if b.shared != nil {
		b.shared.Duck(key, amount, seconds)
		return
	}
	if b.ducks == nil {
		b.ducks = make(map[string]float64)
	}
	b.ducks[key] = amount
	b.apply(seconds)
}

// Unduck removes key's duck; the bus recovers over seconds.
func (b *Bus) Unduck(key string, seconds float64) {
	if b == nil {
		return
	}
	if b.shared != nil {
		b.shared.Unduck(key, seconds)
		return
	}
	delete(b.ducks, key)
	b.apply(seconds)
}

// Volume returns the bus's currently set volume, regardless of mute state.
func (b *Bus) Volume() float64 {
	if b.shared != nil {
		return b.shared.Volume()
	}
	return b.volume
}

// Muted reports whether the bus is currently muted.
func (b *Bus) Muted() bool {
	if b.shared != nil {
		return b.shared.Muted()
	}
	return b.muted
}

// Gain returns the gain applied to the bus now: volume times the lowest duck
// factor, or 0 while muted. On a shared bus it reports volume and mute only;
// ducks live in the page mixer.
func (b *Bus) Gain() float64 {
	if b.shared != nil {
		if b.shared.Muted() {
			return 0
		}
		return b.shared.Volume()
	}
	return b.effective()
}

func (b *Bus) effective() float64 {
	if b.muted {
		return 0
	}
	duck := 1.0
	for _, d := range b.ducks {
		if d < duck {
			duck = d
		}
	}
	return b.volume * duck
}

// apply writes the effective gain. A positive seconds uses the host's
// click-free gain automation when it has any.
func (b *Bus) apply(seconds float64) {
	value := b.effective()
	if b.wetGain != nil {
		if seconds <= 0 || b.host == nil || SetGainTarget(b.wetGain, value, b.host.CurrentTime(), seconds/3) != nil {
			b.wetGain.SetGain(value)
		}
	}
	if seconds > 0 && b.host != nil {
		// A time constant of seconds/3 reaches 95% of the target in seconds.
		if err := SetGainTarget(b.gain, value, b.host.CurrentTime(), seconds/3); err == nil {
			return
		}
	}
	b.gain.SetGain(value)
}

func clamp01(v float64) float64 {
	if v != v || v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func (b *Bus) rewireLocal() {
	if b == nil || b.gain == nil || b.parent == nil {
		return
	}
	b.gain.Disconnect()
	if b.filter != nil {
		b.filter.Disconnect()
	}
	if b.limiter != nil {
		b.limiter.Disconnect()
	}
	var out Node = b.gain
	if b.filterActive && b.filter != nil {
		out.Connect(b.filter)
		out = b.filter
	}
	if b.limiterActive && b.limiter != nil {
		out.Connect(b.limiter)
		out = b.limiter
	}
	out.Connect(b.parent)
	if b.reverbSend != nil {
		b.gain.Connect(b.reverbSend)
	}
	if b.wetGain != nil {
		b.wetGain.Disconnect()
		if b.reverbSend != nil {
			b.wetGain.Connect(b.reverbSend)
		}
	}
}

// SetFilter inserts or updates a biquad filter in series on this bus.
func (b *Bus) SetFilter(cfg BiquadFilterConfig) error {
	if b == nil {
		return errors.New("audio: nil bus")
	}
	if err := audiohost.ValidateFilterConfig(cfg); err != nil {
		return err
	}
	if b.shared != nil {
		fb, ok := b.shared.(FilterableMixerBus)
		if !ok {
			return errors.New("audio: shared bus does not support filters")
		}
		return fb.SetFilter(cfg)
	}
	if b.graph != nil {
		b.graph.mu.Lock()
		defer b.graph.mu.Unlock()
	}
	dsp, ok := b.host.(DSPHost)
	if !ok {
		return errors.New("audio: host does not support DSP filters")
	}
	if b.filter == nil {
		f := dsp.CreateBiquadFilter()
		if f == nil {
			return errors.New("audio: host failed to create biquad filter")
		}
		b.filter = f
	}
	if err := b.filter.Configure(cfg); err != nil {
		return err
	}
	if !b.filterActive {
		b.filterActive = true
		b.rewireLocal()
	}
	return nil
}

// ClearFilter bypasses and removes any active biquad filter on this bus.
func (b *Bus) ClearFilter() error {
	if b == nil {
		return nil
	}
	if b.shared != nil {
		if fb, ok := b.shared.(FilterableMixerBus); ok {
			return fb.ClearFilter()
		}
		return nil
	}
	if b.graph != nil {
		b.graph.mu.Lock()
		defer b.graph.mu.Unlock()
	}
	if b.filterActive {
		b.filterActive = false
		b.rewireLocal()
	}
	return nil
}

// SetLimiter inserts or updates a WebAudio DynamicsCompressorNode acting as a
// peak limiter in series on this bus. Passing a zero LimiterConfig uses
// DefaultLimiterConfig.
func (b *Bus) SetLimiter(cfg LimiterConfig) error {
	if b == nil {
		return errors.New("audio: nil bus")
	}
	cfg, err := audiohost.NormalizeLimiterConfig(cfg)
	if err != nil {
		return err
	}
	if b.shared != nil {
		lb, ok := b.shared.(LimitableMixerBus)
		if !ok {
			return errors.New("audio: shared bus does not support limiters")
		}
		if err := lb.SetLimiter(cfg); err != nil {
			return err
		}
		b.limiterConfig = cfg
		b.limiterActive = true
		return nil
	}
	if b.graph != nil {
		b.graph.mu.Lock()
		defer b.graph.mu.Unlock()
	}
	if b.host == nil {
		return errors.New("audio: bus has no host")
	}
	if b.limiter == nil {
		c := b.host.CreateCompressor()
		if c == nil {
			return errors.New("audio: host failed to create limiter compressor")
		}
		b.limiter = c
	}
	b.limiter.Configure(cfg.Threshold, cfg.Ratio, cfg.Attack, cfg.Release)
	if kn, ok := b.limiter.(KneeCompressorNode); ok {
		kn.SetKnee(cfg.Knee)
	}
	b.limiterConfig = cfg
	if !b.limiterActive {
		b.limiterActive = true
		b.rewireLocal()
	}
	return nil
}

// ClearLimiter bypasses and removes any active peak limiter on this bus.
func (b *Bus) ClearLimiter() error {
	if b == nil {
		return nil
	}
	if b.shared != nil {
		if lb, ok := b.shared.(LimitableMixerBus); ok {
			if err := lb.ClearLimiter(); err != nil {
				return err
			}
		}
		b.limiterActive = false
		b.limiterConfig = LimiterConfig{}
		return nil
	}
	if b.graph != nil {
		b.graph.mu.Lock()
		defer b.graph.mu.Unlock()
	}
	if b.limiterActive {
		b.limiterActive = false
		b.limiterConfig = LimiterConfig{}
		b.rewireLocal()
	}
	return nil
}

// Limiter returns this bus's active peak limiter configuration and whether a
// limiter is currently enabled on the bus.
func (b *Bus) Limiter() (LimiterConfig, bool) {
	if b == nil {
		return LimiterConfig{}, false
	}
	if b.graph != nil && b.shared == nil {
		b.graph.mu.Lock()
		defer b.graph.mu.Unlock()
	}
	if !b.limiterActive {
		return LimiterConfig{}, false
	}
	return b.limiterConfig, true
}

func (b *Bus) hasReverbSend() bool {
	if b == nil {
		return false
	}
	if b.shared != nil {
		return false
	}
	if b.graph != nil {
		b.graph.mu.Lock()
		defer b.graph.mu.Unlock()
	}
	return b.reverbSend != nil
}

func (b *Bus) wetInput() Node {
	if b == nil || b.shared != nil {
		return nil
	}
	if b.graph != nil {
		b.graph.mu.Lock()
		defer b.graph.mu.Unlock()
	}
	if b.wetGain == nil {
		return nil
	}
	return b.wetGain
}

// SetReverbSend sets this bus's post-fader send level in [0, 1] to the mixer's
// shared procedural reverb bus. Master cannot send to reverb to prevent a loop.
func (b *Bus) SetReverbSend(amount float64) error {
	if b == nil {
		return errors.New("audio: nil bus")
	}
	if math.IsNaN(amount) || math.IsInf(amount, 0) {
		return errors.New("audio: invalid reverb send amount")
	}
	if b.id == MasterBus {
		return errors.New("audio: master bus cannot send to reverb")
	}
	amount = clamp01(amount)
	if b.shared != nil {
		rb, ok := b.shared.(ReverbMixerBus)
		if !ok {
			return errors.New("audio: shared bus does not support reverb sends")
		}
		return rb.SetReverbSend(amount)
	}
	if b.graph == nil {
		return errors.New("audio: bus has no graph")
	}
	b.graph.mu.Lock()
	defer b.graph.mu.Unlock()
	convolver, err := b.graph.ensureReverbLocked()
	if err != nil {
		return err
	}
	if b.reverbSend == nil {
		b.reverbSend = b.host.CreateGain()
		b.reverbSend.Connect(convolver)
		b.wetGain = b.host.CreateGain()
		b.wetGain.SetGain(b.effective())
		b.rewireLocal()
	}
	b.reverbSend.SetGain(amount)
	return nil
}

// BusGraph is a game's WebAudio bus tree: one master bus feeding a
// compressor feeding the host's destination, with named child buses from a
// game.AudioManifest connected either to master or to another named bus, per
// game.AudioBus.Parent. On a host that implements SharedMixer the graph is the
// page mixer's buses instead, and the manifest's volumes seed them.
type BusGraph struct {
	mu              sync.Mutex
	host            Host
	master          GainNode
	compressor      CompressorNode
	buses           map[string]*Bus
	reverbConvolver ConvolverNode
	reverbReturn    GainNode
	reverbReady     bool
	reverbDur       float64
	reverbDecay     float64
	reverbWet       float64
}

// NewBusGraph builds the graph described by manifest against host. The master
// bus is available as Bus("master").
func NewBusGraph(host Host, manifest game.AudioManifest) *BusGraph {
	g := &BusGraph{host: host, buses: make(map[string]*Bus, len(manifest.Buses)+1)}
	if shared, ok := host.(SharedMixer); ok {
		if g.buildShared(shared, manifest) {
			return g
		}
	}

	g.master = host.CreateGain()
	g.master.SetGain(orOne(manifest.MasterVolume))
	g.compressor = host.CreateCompressor()
	// These defaults match a widely used game/music mastering compressor
	// shape: a gentle 3:1 ratio starting at -12dB, fast enough attack to
	// catch transients without audibly pumping, and a release long enough to
	// stay musical.
	g.compressor.Configure(-12, 3, 0.008, 0.2)
	g.master.Connect(g.compressor)
	g.compressor.Connect(host.Destination())
	g.buses[MasterBus] = &Bus{id: MasterBus, host: host, gain: g.master, parent: g.compressor, graph: g, volume: orOne(manifest.MasterVolume)}

	for _, spec := range manifest.Buses {
		if spec.ID == "" || spec.ID == MasterBus {
			continue
		}
		gain := host.CreateGain()
		bus := &Bus{id: spec.ID, host: host, gain: gain, graph: g, volume: orOne(spec.Volume), muted: spec.Muted}
		bus.apply(0)
		g.buses[spec.ID] = bus
	}
	for _, spec := range manifest.Buses {
		bus, ok := g.buses[spec.ID]
		if !ok || spec.ID == MasterBus {
			continue
		}
		var parent Node = g.master
		if spec.Parent != "" {
			if p, ok := g.buses[spec.Parent]; ok {
				parent = p.gain
			}
		}
		bus.parent = parent
		bus.gain.Connect(parent)
	}
	return g
}

func (g *BusGraph) ensureReverbLocked() (ConvolverNode, error) {
	if g == nil {
		return nil, errors.New("audio: nil bus graph")
	}
	if g.reverbReady && g.reverbConvolver != nil {
		return g.reverbConvolver, nil
	}
	dsp, ok := g.host.(DSPHost)
	if !ok {
		return nil, errors.New("audio: host does not support DSP reverb")
	}
	conv := dsp.CreateConvolver()
	if conv == nil {
		return nil, errors.New("audio: host failed to create convolver")
	}
	buf, err := dsp.CreateImpulseBuffer(1.8, 2.5)
	if err != nil {
		return nil, err
	}
	if err := conv.SetBuffer(buf); err != nil {
		return nil, err
	}
	ret := g.host.CreateGain()
	ret.SetGain(0.35)
	conv.Connect(ret)
	ret.Connect(g.master)
	g.reverbConvolver = conv
	g.reverbReturn = ret
	g.reverbReady = true
	g.reverbDur = 1.8
	g.reverbDecay = 2.5
	g.reverbWet = 0.35
	return conv, nil
}

// ConfigureReverb updates the procedural ConvolverNode impulse response and
// wet return gain across the mixer's shared reverb aux bus.
func (g *BusGraph) ConfigureReverb(cfg ReverbConfig) error {
	if g == nil {
		return errors.New("audio: nil bus graph")
	}
	dur := cfg.Duration
	if dur == 0 {
		dur = 1.8
	}
	decay := cfg.Decay
	if decay == 0 {
		decay = 2.5
	}
	if math.IsNaN(dur) || math.IsInf(dur, 0) || dur <= 0 || math.IsNaN(decay) || math.IsInf(decay, 0) || decay <= 0 {
		return errors.New("audio: invalid reverb parameters")
	}
	if math.IsNaN(cfg.Wet) || math.IsInf(cfg.Wet, 0) {
		return errors.New("audio: invalid reverb wet gain")
	}
	wet := clamp01(cfg.Wet)
	g.mu.Lock()
	defer g.mu.Unlock()
	if rm, ok := g.host.(ReverbMixer); ok && g.master == nil {
		g.reverbDur = dur
		g.reverbDecay = decay
		g.reverbWet = wet
		return rm.ConfigureReverb(ReverbConfig{Duration: dur, Decay: decay, Wet: wet})
	}
	wasReady := g.reverbReady
	conv, err := g.ensureReverbLocked()
	if err != nil {
		return err
	}
	if !wasReady || g.reverbDur != dur || g.reverbDecay != decay {
		dsp := g.host.(DSPHost)
		buf, err := dsp.CreateImpulseBuffer(dur, decay)
		if err != nil {
			return err
		}
		if err := conv.SetBuffer(buf); err != nil {
			return err
		}
		g.reverbDur = dur
		g.reverbDecay = decay
	}
	g.reverbWet = wet
	g.reverbReturn.SetGain(wet)
	return nil
}

// SetReverbWet updates only the shared reverb aux return gain in [0, 1] without
// regenerating the impulse response buffer when reverb parameters are unchanged.
func (g *BusGraph) SetReverbWet(wet float64) error {
	if g == nil {
		return errors.New("audio: nil bus graph")
	}
	if math.IsNaN(wet) || math.IsInf(wet, 0) {
		return errors.New("audio: invalid reverb wet gain")
	}
	wet = clamp01(wet)
	g.mu.Lock()
	defer g.mu.Unlock()
	if rm, ok := g.host.(ReverbMixer); ok && g.master == nil {
		g.reverbWet = wet
		return rm.ConfigureReverb(ReverbConfig{Duration: g.reverbDur, Decay: g.reverbDecay, Wet: wet})
	}
	if _, err := g.ensureReverbLocked(); err != nil {
		return err
	}
	g.reverbWet = wet
	g.reverbReturn.SetGain(wet)
	return nil
}

// buildShared wires the graph to the page mixer. It reports false when the
// mixer is unavailable, so the caller builds a private graph.
func (g *BusGraph) buildShared(shared SharedMixer, manifest game.AudioManifest) bool {
	master, ok := shared.MixerBus(MasterBus, "")
	if !ok {
		return false
	}
	g.buses[MasterBus] = &Bus{id: MasterBus, host: g.host, shared: master, graph: g}
	if manifest.MasterVolume != 0 {
		master.SetVolume(manifest.MasterVolume)
	}
	for _, spec := range manifest.Buses {
		if spec.ID == "" || spec.ID == MasterBus {
			continue
		}
		mb, ok := shared.MixerBus(spec.ID, spec.Parent)
		if !ok {
			continue
		}
		if spec.Volume != 0 {
			mb.SetVolume(spec.Volume)
		}
		if spec.Muted {
			mb.SetMuted(true)
		}
		g.buses[spec.ID] = &Bus{id: spec.ID, host: g.host, shared: mb, graph: g}
	}
	return true
}

// Bus returns the named bus, or nil if the graph does not have it.
func (g *BusGraph) Bus(id string) *Bus {
	if g == nil {
		return nil
	}
	return g.buses[id]
}

// Master returns the master gain node, mainly for inspection in tests. It is
// nil when the page mixer owns the master bus.
func (g *BusGraph) Master() GainNode { return g.master }

// MasterInput is the node that feeds the master bus.
func (g *BusGraph) MasterInput() Node {
	if b := g.buses[MasterBus]; b != nil {
		return b.Input()
	}
	return nil
}

func orOne(v float64) float64 {
	if v == 0 {
		return 1
	}
	return v
}
