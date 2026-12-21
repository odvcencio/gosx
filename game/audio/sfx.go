package audio

import (
	"errors"
	"math"
	"sync"
	"time"

	"m31labs.dev/gosx/game"
)

// ErrVoiceDropped is returned by SFX.Play when every voice slot is held by
// an equal or higher priority sound, so the new sound was not started.
var ErrVoiceDropped = errors.New("audio: sfx voice limit reached")

// ErrVoiceLate is returned by SFX.Play when the request is later than its
// MaxLate allows.
var ErrVoiceLate = errors.New("audio: sfx cue too late")

const (
	// DefaultOcclusionHalfLife is the default half-life (seconds) for smoothing
	// automatic occlusion transitions across frame updates.
	DefaultOcclusionHalfLife = 0.08
	// DefaultReverbHalfLife is the default half-life (seconds) for smoothing
	// ReverbZone parameter transitions.
	DefaultReverbHalfLife = 0.15
	// DefaultMaxReflectionTaps is the default cap on DelayNode reflection taps per voice.
	DefaultMaxReflectionTaps = 4
	// DefaultMaxReflectionDelay is the default DelayNode max delay in seconds.
	DefaultMaxReflectionDelay = 0.25
)

// SFXConfig sets the pool's limits and spatial audio options. A zero field takes its default.
type SFXConfig struct {
	// Fallback, when set, supplies placeholder sound for a clip that has no
	// asset, failed to load, or is not decoded yet. Nil (the default) keeps
	// the behavior without placeholders: unknown clips are errors and a known
	// clip loads synchronously. See FallbackSource.
	Fallback FallbackSource
	// MaxVoices is the most one-shots playing at once. Default 32.
	MaxVoices int
	// MaxPerClip is the most simultaneous voices of a single clip, so a
	// machine gun does not use every slot. Default 8.
	MaxPerClip int
	// Bus is the bus voices play on unless the request names one. Default sfx.
	Bus string

	// OcclusionSolver and Raycast enable automatic per-frame spatial occlusion
	// solving during SFX.Update / SFX.UpdateWithDelta.
	OcclusionSolver *OcclusionSolver
	Raycast         RaycastFunc
	// OcclusionHalfLife is the exponential smoothing half-life in seconds for
	// automatic occlusion (0 uses DefaultOcclusionHalfLife; negative disables smoothing).
	OcclusionHalfLife float64

	// MaxReflectionTaps caps per-voice DelayNode early-reflection taps
	// (0 uses DefaultMaxReflectionTaps; negative disables reflection taps).
	MaxReflectionTaps int
	// MaxReflectionDelay sets the maximum delay time in seconds for created
	// reflection DelayNodes (0 uses DefaultMaxReflectionDelay).
	MaxReflectionDelay float64
	// ReflectionGain scales early-reflection tap gains (0 uses 1.0; negative disables gain).
	ReflectionGain float64

	// Doppler configures velocity-based Doppler pitch shifting. When nil,
	// DefaultDopplerConfig() is used.
	Doppler *DopplerConfig

	// ReverbBase sets ambient reverb parameters outside all ReverbZones.
	ReverbBase ReverbZoneParams
	// ReverbHalfLife is the smoothing half-life in seconds for ReverbZone
	// transitions (0 uses DefaultReverbHalfLife; negative disables smoothing).
	ReverbHalfLife float64
	// ReverbBus is the bus whose reverb send is enabled when ReverbZones are active
	// (0 uses Bus).
	ReverbBus string
}

// SFXRequest asks the pool to play one clip once.
type SFXRequest struct {
	// Playback names the clip and its volume, rate, bus and, for 3D audio,
	// Position, RefDistance, MaxDistance and RolloffFactor. Loop is ignored;
	// the pool plays one-shots. A nil Position plays the clip unpositioned.
	Playback game.AudioPlayback
	// Priority ranks the voice. When the pool is full, a new voice steals the
	// lowest priority voice if its priority is at least as high; among equals
	// it steals the oldest. Default 0.
	Priority int
	// Asked is when the game wanted the sound, and MaxLate how late it may still
	// start: a cue whose clip loaded too slowly no longer matches what is on
	// screen, and Play drops it with ErrVoiceLate. A zero MaxLate never drops.
	Asked   time.Time
	MaxLate time.Duration
	// Orientation points a directional voice in world space (optional).
	Orientation *game.Vec3
	// Cone configures directional attenuation angles and outer gain (optional).
	Cone *SoundCone
	// Occlusion sets initial acoustic low-pass occlusion in [0, 1].
	Occlusion float64
	// Velocity sets initial emitter velocity in world units/sec for Doppler (optional).
	Velocity *game.Vec3
	// DisableOcclusion opts this voice out of automatic OcclusionSolver updates.
	DisableOcclusion bool
	// DisableReflections opts this voice out of multi-tap early reflections.
	DisableReflections bool
	// DisableDoppler opts this voice out of Doppler pitch scaling.
	DisableDoppler bool
	// DisableReverb opts this voice out of ReverbZone dry/wet blending.
	DisableReverb bool
}

// SFXVoice is one playing one-shot.
type SFXVoice struct {
	sfx                *SFX
	bus                *Bus
	clip               game.AssetID
	priority           int
	seq                uint64
	source             SourceNode
	chain              *sfxChain
	follow             func() (game.Vec3, bool)
	pos                game.Vec3
	prevPos            game.Vec3
	hasPrevPos         bool
	vel                game.Vec3
	positional         bool
	userVolume         float64
	occGain            float64
	reverbDry          float64
	baseRate           float64
	dopplerRate        float64
	appliedRate        float64
	occState           OcclusionResult
	reverbState        ReverbBlendResult
	activeTapGains     [MaxReflectionRays]float64
	activeTapCount     int
	disableOcclusion   bool
	disableReflections bool
	disableDoppler     bool
	disableReverb      bool
	starting           bool
	done               bool
}

type sfxCleanup struct {
	src   SourceNode
	chain *sfxChain
}

type sfxReflectionTap struct {
	delay  DelayNode
	gain   GainNode
	active bool
}

// sfxChain is the per-voice gain (and optional panner) the pool reuses.
type sfxChain struct {
	gain         GainNode
	filter       BiquadFilterNode
	filterActive bool
	panner       PannerNode
	dest         Node
	wetSend      GainNode
	wetTarget    Node
	wetActive    bool
	reflections  []sfxReflectionTap
}

type followTask struct {
	v  *SFXVoice
	fn func() (game.Vec3, bool)
}

type followResult struct {
	v  *SFXVoice
	p  game.Vec3
	ok bool
}

type voiceSnapshot struct {
	v                *SFXVoice
	bus              *Bus
	pos              game.Vec3
	vel              game.Vec3
	baseRate         float64
	occPrev          OcclusionResult
	revPrev          ReverbBlendResult
	disableOcclusion bool
	disableDoppler   bool
	disableReverb    bool
}

type voiceSolved struct {
	v           *SFXVoice
	bus         *Bus
	wetTarget   Node
	hasOcc      bool
	occTarget   OcclusionResult
	occSmoothed OcclusionResult
	hasDoppler  bool
	doppler     float64
	targetRate  float64
	hasRev      bool
	rev         ReverbBlendResult
}

// SFX is a pooled one-shot player with voice limits, priorities and optional
// 3D positioning. Register assets with Player.LoadManifest or
// Player.RegisterBuffer; SFXConfig.Fallback may supply placeholders for assets
// that are not ready. The per-voice gain and
// panner nodes are pooled and reused; only the single-use source nodes the
// browser requires are created per play.
type SFX struct {
	mixer      *Mixer
	player     *Player
	cfg        SFXConfig
	fallbackMu sync.Mutex // guards library and fallback, including rendering
	library    *Library
	fallback   map[fallbackKey]fallbackBuffer

	updateMu           sync.Mutex
	mu                 sync.Mutex
	reverbMu           sync.Mutex
	voices             []*SFXVoice
	seq                uint64
	freeGain           []*sfxChain
	freePan            []*sfxChain
	created            int
	dropped            int
	stolen             int
	listenerPos        game.Vec3
	prevListenerPos    game.Vec3
	hasPrevListenerPos bool
	listenerFwd        game.Vec3
	listenerUp         game.Vec3
	listenerVel        game.Vec3
	hasListener        bool
	occSolver          *OcclusionSolver
	raycast            RaycastFunc
	occHalfLife        float64
	doppler            DopplerConfig
	registeredZones    []*ReverbZone
	followTasks        []followTask
	followResults      []followResult
	reverbZones        []*ReverbZone
	voiceSnapshots     []voiceSnapshot
	solved             []voiceSolved
	reverbState        ReverbBlendResult
	reverbHalfLife     float64
	reverbWasActive    bool
	reverbSendEnsured  bool
	reverbAppliedInit  bool
	lastAppliedDur     float64
	lastAppliedDecay   float64
	lastAppliedWet     float64
	lastUpdateHostTime float64
	hasHostTime        bool
	lastUpdateWall     time.Time
}

// NewSFX builds a pool that plays through mixer's buses. It never calls
// SFXConfig.Fallback. Play asks for placeholders lazily; use PrepareFallback
// during loading to avoid the first-miss cost for selected IDs.
func NewSFX(mixer *Mixer, player *Player, cfg SFXConfig) *SFX {
	if cfg.MaxVoices <= 0 {
		cfg.MaxVoices = 32
	}
	if cfg.MaxPerClip <= 0 {
		cfg.MaxPerClip = 8
	}
	if cfg.Bus == "" {
		cfg.Bus = SFXBus
	}
	if cfg.ReverbBus == "" {
		cfg.ReverbBus = cfg.Bus
	}
	occHalfLife := cfg.OcclusionHalfLife
	if occHalfLife == 0 {
		occHalfLife = DefaultOcclusionHalfLife
	} else if occHalfLife < 0 {
		occHalfLife = 0
	}
	reverbHalfLife := cfg.ReverbHalfLife
	if reverbHalfLife == 0 {
		reverbHalfLife = DefaultReverbHalfLife
	} else if reverbHalfLife < 0 {
		reverbHalfLife = 0
	}
	if cfg.MaxReflectionTaps == 0 {
		cfg.MaxReflectionTaps = DefaultMaxReflectionTaps
	} else if cfg.MaxReflectionTaps < 0 {
		cfg.MaxReflectionTaps = 0
	} else if cfg.MaxReflectionTaps > MaxReflectionRays {
		cfg.MaxReflectionTaps = MaxReflectionRays
	}
	if cfg.MaxReflectionDelay <= 0 {
		cfg.MaxReflectionDelay = DefaultMaxReflectionDelay
	}
	if cfg.ReflectionGain == 0 {
		cfg.ReflectionGain = 1.0
	} else if cfg.ReflectionGain < 0 {
		cfg.ReflectionGain = 0
	}
	doppler := DefaultDopplerConfig()
	if cfg.Doppler != nil {
		doppler = cfg.Doppler.normalized()
	}

	baseRev := cfg.ReverbBase.Resolved()
	s := &SFX{
		mixer:          mixer,
		player:         player,
		cfg:            cfg,
		listenerFwd:    game.Vec3{Z: -1},
		listenerUp:     game.Vec3{Y: 1},
		occSolver:      cfg.OcclusionSolver,
		raycast:        cfg.Raycast,
		occHalfLife:    occHalfLife,
		doppler:        doppler,
		reverbHalfLife: reverbHalfLife,
		reverbState: ReverbBlendResult{
			Duration: baseRev.Duration,
			Decay:    baseRev.Decay,
			Wet:      baseRev.Wet,
			Dry:      baseRev.Dry,
		},
		lastUpdateWall: time.Now(),
	}
	if mixer != nil && mixer.host != nil {
		s.lastUpdateHostTime = mixer.host.CurrentTime()
		s.hasHostTime = true
	}
	return s
}

// PrepareSpatial creates and pools one reusable spatial chain without starting
// playback. It returns ErrUnsupported when the mixer host cannot position sounds.
func (s *SFX) PrepareSpatial() error {
	spatial, ok := s.mixer.host.(SpatialHost)
	if !ok {
		return ErrUnsupported
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.freePan) > 0 {
		return nil
	}
	for _, v := range s.voices {
		if v.chain != nil && v.chain.panner != nil {
			return nil
		}
	}
	s.recycleChainLocked(s.takeChainLocked(true, spatial))
	return nil
}

// Play starts one voice. It returns ErrVoiceDropped when the pool is full of
// sounds that outrank the request, and ErrUnsupported when the request has a
// Position and the host cannot position sounds.
//
// Play is a control API for the calling game goroutine, never an audio callback.
// The audio worklet renders separately; source-ended callbacks only clean up
// voices. With SFXConfig.Fallback set, the first miss for an id asks the source
// and uploads its PCM synchronously, then caches it in this pool by id and
// sample rate. Use PrepareFallback during loading if that latency matters.
func (s *SFX) Play(req SFXRequest) (*SFXVoice, error) {
	pb := req.Playback
	if req.MaxLate > 0 && !req.Asked.IsZero() && time.Since(req.Asked) > req.MaxLate {
		s.mu.Lock()
		s.dropped++
		s.mu.Unlock()
		return nil, ErrVoiceLate
	}
	spatial, _ := s.mixer.host.(SpatialHost)
	if pb.Position != nil && spatial == nil {
		return nil, ErrUnsupported
	}
	clip, buffer, err := s.sfxBuffer(pb.Clip)
	if err != nil {
		return nil, err
	}
	// Buffer acquisition may have fetched and decoded synchronously: a cue
	// that is late now is dropped, never admitted (or allowed to steal).
	if req.MaxLate > 0 && !req.Asked.IsZero() && time.Since(req.Asked) > req.MaxLate {
		s.mu.Lock()
		s.dropped++
		s.mu.Unlock()
		return nil, ErrVoiceLate
	}

	host := s.mixer.host
	busID := firstNonEmpty(pb.Bus, clip.Bus, s.cfg.Bus)
	dest := s.mixer.Bus(busID)
	if dest == nil {
		dest = s.mixer.Bus(s.cfg.Bus)
	}
	if dest == nil {
		dest = s.mixer.Bus(MasterBus)
	}
	out := dest.Input()

	s.mu.Lock()
	cleanups, ok := s.admitLocked(pb.Clip, req.Priority)
	if !ok {
		s.dropped++
		s.mu.Unlock()
		s.finalizeCleanups(cleanups)
		return nil, ErrVoiceDropped
	}
	s.seq++
	chain := s.takeChainLocked(pb.Position != nil, spatial)
	source := host.CreateSource(buffer)
	baseRate := firstNonZero(pb.Rate, clip.Rate, 1)
	userVolume := firstNonZero(pb.Volume, clip.Volume, 1)
	occInit := clamp01(req.Occlusion)
	var pos game.Vec3
	if pb.Position != nil {
		pos = *pb.Position
	}
	var vel game.Vec3
	if req.Velocity != nil {
		vel = *req.Velocity
	}
	baseRev := s.cfg.ReverbBase.Resolved()
	v := &SFXVoice{
		sfx:         s,
		bus:         dest,
		clip:        pb.Clip,
		priority:    req.Priority,
		seq:         s.seq,
		source:      source,
		chain:       chain,
		pos:         pos,
		prevPos:     pos,
		hasPrevPos:  pb.Position != nil,
		vel:         vel,
		positional:  pb.Position != nil,
		userVolume:  userVolume,
		occGain:     1.0,
		reverbDry:   1.0,
		baseRate:    baseRate,
		dopplerRate: 1.0,
		appliedRate: baseRate,
		occState: OcclusionResult{
			Transmittance: 1.0 - occInit,
			Occlusion:     occInit,
			CutoffHz:      OcclusionCutoffHz(occInit),
			DirectGain:    1.0,
		},
		reverbState: ReverbBlendResult{
			Duration: baseRev.Duration,
			Decay:    baseRev.Decay,
			Wet:      baseRev.Wet,
			Dry:      baseRev.Dry,
		},
		disableOcclusion:   req.DisableOcclusion,
		disableReflections: req.DisableReflections,
		disableDoppler:     req.DisableDoppler,
		disableReverb:      req.DisableReverb,
		starting:           true,
	}
	s.voices = append(s.voices, v)
	s.mu.Unlock()

	s.finalizeCleanups(cleanups)

	source.SetPlaybackRate(baseRate)
	source.SetLoop(false)
	chain.gain.SetGain(userVolume)
	if chain.panner != nil {
		// A recycled panner keeps its distances: omitted values resolve to
		// the fresh-node defaults (refDistance 1, maxDistance 10000) so a
		// reused chain sounds like a new one. Configure only applies
		// positive distances.
		refDistance := pb.RefDistance
		if refDistance <= 0 {
			refDistance = 1
		}
		maxDistance := pb.MaxDistance
		if maxDistance <= 0 {
			maxDistance = 10000
		}
		_ = chain.panner.Configure("", refDistance, maxDistance, pb.RolloffFactor)
		_ = chain.panner.SetPosition(pb.Position.X, pb.Position.Y, pb.Position.Z)
		if dp, ok := chain.panner.(DirectionalPannerNode); ok {
			if req.Orientation != nil {
				_ = dp.SetOrientation(req.Orientation.X, req.Orientation.Y, req.Orientation.Z)
			} else {
				_ = dp.SetOrientation(1, 0, 0)
			}
			if req.Cone != nil {
				_ = dp.SetCone(req.Cone.InnerAngle, req.Cone.OuterAngle, req.Cone.OuterGain)
			} else {
				_ = dp.SetCone(360, 360, 0)
			}
		}
		chain.panner.Connect(out)
	} else {
		chain.gain.Connect(out)
	}
	chain.dest = out
	if req.Occlusion > 0 {
		_ = v.SetOcclusion(req.Occlusion)
	}
	source.Connect(chain.gain)
	source.OnEnded(func() { v.finish() })
	source.Start(host.CurrentTime())

	s.mu.Lock()
	v.starting = false
	var postCleanup []sfxCleanup
	if v.done && (v.source != nil || v.chain != nil) {
		postCleanup = append(postCleanup, sfxCleanup{src: v.source, chain: v.chain})
		v.source, v.chain = nil, nil
	}
	s.mu.Unlock()
	if len(postCleanup) > 0 {
		s.finalizeCleanups(postCleanup)
	}
	return v, nil
}

// admitLocked makes room for one more voice of clip at priority, stealing the
// least important voice if needed. It reports false if nothing may be stolen.
func (s *SFX) admitLocked(clip game.AssetID, priority int) ([]sfxCleanup, bool) {
	var cleanups []sfxCleanup
	// Per-clip limit first, so a flood of one clip cannot evict others.
	count := 0
	for _, v := range s.voices {
		if v.clip == clip {
			count++
		}
	}
	if count >= s.cfg.MaxPerClip {
		victim := s.pickVictimLocked(func(v *SFXVoice) bool { return v.clip == clip }, priority)
		if victim == nil {
			return nil, false
		}
		if c := s.stealLocked(victim); c.src != nil || c.chain != nil {
			cleanups = append(cleanups, c)
		}
	}
	if len(s.voices) >= s.cfg.MaxVoices {
		victim := s.pickVictimLocked(func(*SFXVoice) bool { return true }, priority)
		if victim == nil {
			return cleanups, false
		}
		if c := s.stealLocked(victim); c.src != nil || c.chain != nil {
			cleanups = append(cleanups, c)
		}
	}
	return cleanups, true
}

// pickVictimLocked returns the lowest priority, then oldest, voice that match
// accepts and that priority outranks or equals; nil if none.
func (s *SFX) pickVictimLocked(match func(*SFXVoice) bool, priority int) *SFXVoice {
	var victim *SFXVoice
	for _, v := range s.voices {
		if !match(v) || v.priority > priority {
			continue
		}
		if victim == nil || v.priority < victim.priority || (v.priority == victim.priority && v.seq < victim.seq) {
			victim = v
		}
	}
	return victim
}

// stealLocked releases v from the active voice list without dropping s.mu.
// The caller must execute the returned sfxCleanup outside s.mu.
func (s *SFX) stealLocked(v *SFXVoice) sfxCleanup {
	s.stolen++
	s.removeLocked(v)
	v.done = true
	if v.starting {
		return sfxCleanup{}
	}
	src, chain := v.source, v.chain
	v.source, v.chain = nil, nil
	return sfxCleanup{src: src, chain: chain}
}

func (s *SFX) finalizeCleanups(cleanups []sfxCleanup) {
	for _, c := range cleanups {
		if c.src != nil {
			c.src.OnEnded(nil)
			c.src.Stop(s.mixer.host.CurrentTime())
			c.src.Disconnect()
		}
		if c.chain != nil {
			resetSFXChain(c.chain)
		}
	}
	var hasChain bool
	for _, c := range cleanups {
		if c.chain != nil {
			hasChain = true
			break
		}
	}
	if !hasChain {
		return
	}
	s.mu.Lock()
	for _, c := range cleanups {
		s.recycleChainLocked(c.chain)
	}
	s.mu.Unlock()
}

func (s *SFX) removeLocked(v *SFXVoice) {
	for i, x := range s.voices {
		if x == v {
			s.voices = append(s.voices[:i], s.voices[i+1:]...)
			return
		}
	}
}

func (s *SFX) takeChainLocked(positional bool, spatial SpatialHost) *sfxChain {
	if positional {
		if n := len(s.freePan); n > 0 {
			c := s.freePan[n-1]
			s.freePan = s.freePan[:n-1]
			return c
		}
		g := s.mixer.host.CreateGain()
		p := spatial.CreatePanner()
		g.Connect(p)
		s.created++
		return &sfxChain{gain: g, panner: p}
	}
	if n := len(s.freeGain); n > 0 {
		c := s.freeGain[n-1]
		s.freeGain = s.freeGain[:n-1]
		return c
	}
	s.created++
	return &sfxChain{gain: s.mixer.host.CreateGain()}
}

func resetSFXChain(chain *sfxChain) {
	if chain == nil {
		return
	}
	if chain.panner != nil {
		chain.panner.Disconnect()
	} else {
		chain.gain.Disconnect()
	}
	if chain.filterActive {
		chain.gain.Disconnect()
		if chain.filter != nil {
			chain.filter.Disconnect()
		}
		if chain.panner != nil {
			chain.gain.Connect(chain.panner)
		}
		chain.filterActive = false
	}
	for i := range chain.reflections {
		tap := &chain.reflections[i]
		if tap.gain != nil {
			tap.gain.SetGain(0)
			tap.gain.Disconnect()
		}
		if tap.delay != nil {
			tap.delay.Disconnect()
		}
		tap.active = false
	}
	if chain.wetSend != nil {
		chain.wetSend.SetGain(0)
		chain.wetSend.Disconnect()
		chain.wetActive = false
	}
	chain.wetTarget = nil
	chain.dest = nil
}

func (s *SFX) recycleChainLocked(c *sfxChain) {
	if c == nil {
		return
	}
	if c.panner != nil {
		s.freePan = append(s.freePan, c)
		return
	}
	s.freeGain = append(s.freeGain, c)
}

// finish runs when v's source ends naturally.
func (v *SFXVoice) finish() {
	s := v.sfx
	s.mu.Lock()
	if v.done {
		s.mu.Unlock()
		return
	}
	v.done = true
	s.removeLocked(v)
	if v.starting {
		s.mu.Unlock()
		return
	}
	src, chain := v.source, v.chain
	v.source, v.chain = nil, nil
	s.mu.Unlock()

	if src != nil {
		src.Disconnect()
	}
	if chain != nil {
		resetSFXChain(chain)
		s.mu.Lock()
		s.recycleChainLocked(chain)
		s.mu.Unlock()
	}
}

// Stop ends the voice now. Stopping a finished voice is a no-op.
func (v *SFXVoice) Stop() {
	if v == nil {
		return
	}
	s := v.sfx
	s.mu.Lock()
	if v.done {
		s.mu.Unlock()
		return
	}
	cleanup := s.stealLocked(v)
	s.stolen--
	s.mu.Unlock()
	if cleanup.src != nil || cleanup.chain != nil {
		s.finalizeCleanups([]sfxCleanup{cleanup})
	}
}

// Active reports whether the voice is still playing.
func (v *SFXVoice) Active() bool {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	return !v.done
}

// SetVolume changes the voice's own gain without clobbering automatic
// occlusion or reverb dry attenuation.
func (v *SFXVoice) SetVolume(volume float64) {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	v.userVolume = volume
	v.refreshGainLocked()
}

func (v *SFXVoice) refreshGainLocked() {
	if v.chain == nil {
		return
	}
	v.chain.gain.SetGain(v.userVolume * v.occGain * v.reverbDry)
	wetBypass := clamp01(1.0 - v.reverbDry)
	if !v.disableReverb && wetBypass > 1e-6 && v.source != nil && v.chain.wetTarget != nil && v.sfx != nil && v.sfx.mixer != nil && v.sfx.mixer.host != nil {
		if v.chain.wetSend == nil {
			v.chain.wetSend = v.sfx.mixer.host.CreateGain()
		}
		if !v.chain.wetActive {
			v.source.Connect(v.chain.wetSend)
			v.chain.wetSend.Connect(v.chain.wetTarget)
			v.chain.wetActive = true
		}
		v.chain.wetSend.SetGain(v.userVolume * v.occGain * wetBypass)
	} else if v.chain.wetSend != nil && v.chain.wetActive {
		v.chain.wetSend.SetGain(0)
	}
	for i := 0; i < v.activeTapCount && i < len(v.chain.reflections); i++ {
		tap := &v.chain.reflections[i]
		if tap.active && tap.gain != nil {
			tap.gain.SetGain(v.activeTapGains[i] * v.userVolume)
		}
	}
}

// SetPlaybackRate updates the voice's base playback rate while preserving any
// active Doppler pitch multiplier.
func (v *SFXVoice) SetPlaybackRate(rate float64) {
	if rate <= 0 || math.IsNaN(rate) || math.IsInf(rate, 0) {
		return
	}
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	v.baseRate = rate
	if v.source == nil || v.done {
		return
	}
	d := v.dopplerRate
	if d <= 0 {
		d = 1
	}
	effective := rate * d
	v.appliedRate = effective
	v.source.SetPlaybackRate(effective)
}

// SetVelocity updates the emitter's world-space velocity vector (units/sec)
// for Doppler pitch calculation.
func (v *SFXVoice) SetVelocity(vel game.Vec3) {
	v.sfx.mu.Lock()
	v.vel = vel
	v.sfx.mu.Unlock()
}

// Velocity returns the emitter's current velocity vector.
func (v *SFXVoice) Velocity() game.Vec3 {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	return v.vel
}

// Position returns the voice's world position and whether it is positional.
func (v *SFXVoice) Position() (game.Vec3, bool) {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	return v.pos, v.positional
}

// Occlusion returns the voice's most recent smoothed occlusion state.
func (v *SFXVoice) Occlusion() OcclusionResult {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	return v.occState
}

// Reverb returns the voice's most recent blended ReverbZone state.
func (v *SFXVoice) Reverb() ReverbBlendResult {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	return v.reverbState
}

// SetPosition moves a positioned voice. It returns ErrUnsupported for a voice
// that was started without a Position.
func (v *SFXVoice) SetPosition(p game.Vec3) error {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	chain := v.chain
	if chain == nil {
		return nil
	}
	if chain.panner == nil {
		return ErrUnsupported
	}
	v.pos = p
	return chain.panner.SetPosition(p.X, p.Y, p.Z)
}

// SetOrientation points a directional 3D voice along dir.
func (v *SFXVoice) SetOrientation(dir game.Vec3) error {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	chain := v.chain
	if chain == nil {
		return nil
	}
	if chain.panner == nil {
		return ErrUnsupported
	}
	dp, ok := chain.panner.(DirectionalPannerNode)
	if !ok {
		return ErrUnsupported
	}
	return dp.SetOrientation(dir.X, dir.Y, dir.Z)
}

// SetCone sets directional cone attenuation angles (in degrees) and outer gain.
func (v *SFXVoice) SetCone(cone SoundCone) error {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	chain := v.chain
	if chain == nil {
		return nil
	}
	if chain.panner == nil {
		return ErrUnsupported
	}
	dp, ok := chain.panner.(DirectionalPannerNode)
	if !ok {
		return ErrUnsupported
	}
	return dp.SetCone(cone.InnerAngle, cone.OuterAngle, cone.OuterGain)
}

// SetOcclusion applies an acoustic low-pass occlusion factor in [0, 1] on the
// voice (0 = 20 kHz open, 1 = 300 Hz muffled).
func (v *SFXVoice) SetOcclusion(occlusion float64) error {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	occ := clamp01(occlusion)
	cutoff := OcclusionCutoffHz(occ)
	v.occState.Occlusion = occ
	v.occState.Transmittance = 1.0 - occ
	v.occState.CutoffHz = cutoff
	return v.setOcclusionCutoffLocked(occ, cutoff)
}

// ApplyOcclusionResult applies low-pass cutoff, direct-path gain (preserving
// user volume), and multi-tap early reflections from res onto the voice.
func (v *SFXVoice) ApplyOcclusionResult(res OcclusionResult) error {
	v.sfx.mu.Lock()
	defer v.sfx.mu.Unlock()
	return v.applySmoothedOcclusionLocked(res, res)
}

func (v *SFXVoice) applySmoothedOcclusionLocked(smoothed, target OcclusionResult) error {
	if v.chain == nil || v.done {
		return nil
	}
	v.occState = smoothed
	cutoff := smoothed.CutoffHz
	if cutoff <= 0 || math.IsNaN(cutoff) {
		cutoff = OcclusionCutoffHz(smoothed.Occlusion)
	}
	err := v.setOcclusionCutoffLocked(smoothed.Occlusion, cutoff)

	if smoothed.DirectGain > 0 && !math.IsNaN(smoothed.DirectGain) {
		v.occGain = clamp01(smoothed.DirectGain)
	} else if smoothed.Occlusion <= 0 && smoothed.Transmittance >= 1 {
		v.occGain = 1.0
	}

	reflRatio := 1.0
	if target.EarlyReflectionGain > 1e-6 && smoothed.EarlyReflectionGain >= 0 {
		reflRatio = clamp01(smoothed.EarlyReflectionGain / target.EarlyReflectionGain)
	}
	v.applyReflectionsLocked(target, reflRatio)
	v.refreshGainLocked()
	return err
}

func (v *SFXVoice) setOcclusionCutoffLocked(occlusion, cutoffHz float64) error {
	chain := v.chain
	if chain == nil {
		return nil
	}
	if !chain.filterActive && (occlusion <= 0 || math.IsNaN(occlusion)) {
		return nil
	}
	if cutoffHz <= 0 || math.IsNaN(cutoffHz) {
		cutoffHz = OcclusionCutoffHz(occlusion)
	}
	if chain.filter == nil {
		dsp, ok := v.sfx.mixer.host.(DSPHost)
		if !ok {
			return ErrUnsupported
		}
		f := dsp.CreateBiquadFilter()
		if f == nil {
			return ErrUnsupported
		}
		chain.filter = f
	}
	cfg := BiquadFilterConfig{
		Type:      FilterLowpass,
		Frequency: cutoffHz,
		Q:         0.707,
	}
	if err := chain.filter.Configure(cfg); err != nil {
		return err
	}
	if !chain.filterActive {
		var next Node = chain.dest
		if chain.panner != nil {
			next = chain.panner
		}
		if next != nil {
			chain.gain.Disconnect()
			chain.gain.Connect(chain.filter)
			chain.filter.Connect(next)
			chain.filterActive = true
		}
	}
	return nil
}

func (v *SFXVoice) applyReflectionsLocked(res OcclusionResult, gainScale float64) {
	chain := v.chain
	s := v.sfx
	if chain == nil || v.source == nil || chain.dest == nil {
		return
	}
	maxTaps := s.cfg.MaxReflectionTaps
	if v.disableReflections || maxTaps <= 0 || s.cfg.ReflectionGain <= 0 || res.ReflectionCount <= 0 {
		v.activeTapCount = 0
		for i := range chain.reflections {
			tap := &chain.reflections[i]
			if tap.active && tap.gain != nil {
				tap.gain.SetGain(0)
			}
		}
		return
	}

	delayHost, ok := s.mixer.host.(DelayHost)
	if !ok {
		return
	}

	// Select top K strongest taps into a stack-allocated array (zero heap allocs).
	var top [MaxReflectionRays]EarlyReflection
	n := res.ReflectionCount
	if n > MaxReflectionRays {
		n = MaxReflectionRays
	}
	for i := 0; i < n; i++ {
		top[i] = res.Reflections[i]
	}
	k := n
	if k > maxTaps {
		k = maxTaps
	}
	for i := 0; i < k; i++ {
		best := i
		for j := i + 1; j < n; j++ {
			if top[j].Gain > top[best].Gain {
				best = j
			}
		}
		if best != i {
			top[i], top[best] = top[best], top[i]
		}
	}

	maxDelay := s.cfg.MaxReflectionDelay
	activeCount := 0
	for i := 0; i < k; i++ {
		if i >= len(chain.reflections) {
			d, err := delayHost.CreateDelay(maxDelay)
			if err != nil || d == nil {
				break
			}
			g := s.mixer.host.CreateGain()
			g.SetGain(0)
			chain.reflections = append(chain.reflections, sfxReflectionTap{delay: d, gain: g})
		}
		tap := &chain.reflections[i]
		delaySec := clampRange(top[i].DelaySeconds, 0, maxDelay)
		_ = tap.delay.SetDelay(delaySec)
		baseTapGain := clamp01(top[i].Gain * s.cfg.ReflectionGain * gainScale)
		v.activeTapGains[i] = baseTapGain
		tap.gain.SetGain(baseTapGain * v.userVolume)
		if !tap.active {
			v.source.Connect(tap.delay)
			tap.delay.Connect(tap.gain)
			tap.gain.Connect(chain.dest)
			tap.active = true
		}
		activeCount++
	}
	v.activeTapCount = activeCount
	for i := activeCount; i < len(chain.reflections); i++ {
		tap := &chain.reflections[i]
		if tap.active && tap.gain != nil {
			tap.gain.SetGain(0)
		}
	}
}

// Follow makes the voice track a moving source. SFX.Update calls fn each
// frame and moves the voice to the point it returns; when fn reports false
// (the object is gone) the voice stops following and keeps its last position.
func (v *SFXVoice) Follow(fn func() (game.Vec3, bool)) {
	v.sfx.mu.Lock()
	v.follow = fn
	v.sfx.mu.Unlock()
}

// SetOcclusionSolver configures automatic per-frame occlusion solving and
// exponential smoothing (halfLifeSeconds <= 0 disables smoothing).
func (s *SFX) SetOcclusionSolver(solver *OcclusionSolver, raycast RaycastFunc, halfLifeSeconds float64) {
	if halfLifeSeconds < 0 || math.IsNaN(halfLifeSeconds) || math.IsInf(halfLifeSeconds, 0) {
		halfLifeSeconds = 0
	}
	s.mu.Lock()
	s.occSolver = solver
	s.raycast = raycast
	s.occHalfLife = halfLifeSeconds
	s.mu.Unlock()
}

// SetDoppler updates Doppler pitch scaling configuration (Factor <= 0 disables Doppler).
func (s *SFX) SetDoppler(cfg DopplerConfig) {
	s.mu.Lock()
	s.doppler = cfg.normalized()
	if s.doppler.Factor <= 0 {
		// Disabling Doppler resolves to a multiplier of one: restore each
		// active voice's base rate instead of leaving it pitch-shifted.
		for _, v := range s.voices {
			if v.done || v.starting || v.source == nil || v.dopplerRate == 1 {
				continue
			}
			v.dopplerRate = 1
			v.appliedRate = v.baseRate
			v.source.SetPlaybackRate(v.baseRate)
		}
	}
	s.mu.Unlock()
}

// Doppler returns the current Doppler configuration.
func (s *SFX) Doppler() DopplerConfig {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.doppler
}

// SetListenerVelocity updates the shared listener's world velocity (units/sec)
// for Doppler pitch calculation.
func (s *SFX) SetListenerVelocity(vel game.Vec3) {
	s.mu.Lock()
	s.listenerVel = vel
	s.mu.Unlock()
}

// ListenerVelocity returns the shared listener's velocity vector.
func (s *SFX) ListenerVelocity() game.Vec3 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.listenerVel
}

// ListenerPosition returns the last recorded listener world position and whether
// SetListener has been called.
func (s *SFX) ListenerPosition() (game.Vec3, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.listenerPos, s.hasListener
}

// AddReverbZone registers a 3D ReverbZone for spatial blending.
func (s *SFX) AddReverbZone(zone *ReverbZone) {
	if zone == nil {
		return
	}
	s.mu.Lock()
	for _, existing := range s.registeredZones {
		if existing == zone {
			s.mu.Unlock()
			return
		}
	}
	s.registeredZones = append(s.registeredZones, zone)
	s.mu.Unlock()
}

// RemoveReverbZone unregisters zone from spatial reverb blending.
func (s *SFX) RemoveReverbZone(zone *ReverbZone) {
	if zone == nil {
		return
	}
	s.mu.Lock()
	for i, existing := range s.registeredZones {
		if existing == zone {
			copy(s.registeredZones[i:], s.registeredZones[i+1:])
			s.registeredZones[len(s.registeredZones)-1] = nil
			s.registeredZones = s.registeredZones[:len(s.registeredZones)-1]
			break
		}
	}
	s.mu.Unlock()
}

// ClearReverbZones removes all registered ReverbZones.
func (s *SFX) ClearReverbZones() {
	s.mu.Lock()
	clear(s.registeredZones)
	s.registeredZones = nil
	s.mu.Unlock()
}

// SetReverbZones replaces the registered ReverbZone list.
func (s *SFX) SetReverbZones(zones []*ReverbZone) {
	s.mu.Lock()
	clear(s.registeredZones)
	s.registeredZones = append(s.registeredZones[:0], zones...)
	s.mu.Unlock()
}

// ReverbZones returns a snapshot of registered ReverbZones.
func (s *SFX) ReverbZones() []*ReverbZone {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]*ReverbZone(nil), s.registeredZones...)
}

// CurrentReverb returns the listener's most recent blended ReverbZone state.
func (s *SFX) CurrentReverb() ReverbBlendResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reverbState
}

// Update advances following voices, automatic occlusion smoothing, multi-tap
// early reflections, ReverbZone blending, and Doppler pitch scaling using
// elapsed host or wall-clock time. Call once per frame after simulation.
func (s *SFX) Update() {
	hostNow := s.mixer.host.CurrentTime()
	var dt float64
	s.mu.Lock()
	if s.hasHostTime && hostNow > s.lastUpdateHostTime {
		dt = hostNow - s.lastUpdateHostTime
		s.lastUpdateHostTime = hostNow
		s.lastUpdateWall = time.Now()
	} else {
		now := time.Now()
		if !s.lastUpdateWall.IsZero() {
			dt = now.Sub(s.lastUpdateWall).Seconds()
		}
		s.lastUpdateHostTime = hostNow
		s.hasHostTime = true
		s.lastUpdateWall = now
	}
	s.mu.Unlock()
	if dt > 0.25 {
		dt = 0.25
	}
	s.UpdateWithDelta(dt)
}

// UpdateWithDelta advances following voices, automatic occlusion smoothing,
// multi-tap early reflections, ReverbZone blending, and Doppler pitch scaling
// using an explicit frame time delta in seconds.
func (s *SFX) UpdateWithDelta(dtSeconds float64) {
	if dtSeconds < 0 || math.IsNaN(dtSeconds) || math.IsInf(dtSeconds, 0) {
		dtSeconds = 0
	}
	s.updateMu.Lock()
	defer s.updateMu.Unlock()
	defer s.resetUpdateScratch()
	s.followTasks = s.followTasks[:0]
	s.followResults = s.followResults[:0]
	s.reverbZones = s.reverbZones[:0]
	s.voiceSnapshots = s.voiceSnapshots[:0]
	s.solved = s.solved[:0]

	// 1. Snapshot voices and follow callbacks under s.mu, then invoke callbacks outside s.mu.
	s.mu.Lock()
	for _, v := range s.voices {
		if v.done || v.starting {
			continue
		}
		if v.follow != nil {
			s.followTasks = append(s.followTasks, followTask{v: v, fn: v.follow})
		}
	}
	s.mu.Unlock()

	for _, ft := range s.followTasks {
		p, ok := ft.fn()
		s.followResults = append(s.followResults, followResult{v: ft.v, p: p, ok: ok})
	}

	// 2. Apply follow updates, auto-velocity, and snapshot spatial voice work under s.mu.
	s.mu.Lock()
	for _, fr := range s.followResults {
		if fr.v.done || fr.v.starting {
			continue
		}
		if !fr.ok {
			fr.v.follow = nil
			continue
		}
		if fr.v.chain != nil && fr.v.chain.panner != nil {
			fr.v.pos = fr.p
			_ = fr.v.chain.panner.SetPosition(fr.p.X, fr.p.Y, fr.p.Z)
		}
	}

	dopplerCfg := s.doppler
	if dopplerCfg.AutoVelocity && dtSeconds > 0 {
		if s.hasPrevListenerPos {
			s.listenerVel = vecScale(vecSub(s.listenerPos, s.prevListenerPos), 1.0/dtSeconds)
		}
		s.prevListenerPos = s.listenerPos
		s.hasPrevListenerPos = true
	}

	listenerPos := s.listenerPos
	listenerVel := s.listenerVel
	occSolver := s.occSolver
	raycast := s.raycast
	occHalfLife := s.occHalfLife
	s.reverbZones = append(s.reverbZones[:0], s.registeredZones...)
	zones := s.reverbZones
	reverbBase := s.cfg.ReverbBase
	reverbHalfLife := s.reverbHalfLife
	prevListenerRev := s.reverbState
	reverbActive := len(zones) > 0 || s.reverbWasActive
	reverbBusID := s.cfg.ReverbBus
	reverbSendEnsured := s.reverbSendEnsured

	for _, v := range s.voices {
		if v.done || v.starting || !v.positional {
			continue
		}
		if dopplerCfg.AutoVelocity && dtSeconds > 0 {
			if v.hasPrevPos {
				v.vel = vecScale(vecSub(v.pos, v.prevPos), 1.0/dtSeconds)
			}
			v.prevPos = v.pos
			v.hasPrevPos = true
		}
		s.voiceSnapshots = append(s.voiceSnapshots, voiceSnapshot{
			v:                v,
			bus:              v.bus,
			pos:              v.pos,
			vel:              v.vel,
			baseRate:         v.baseRate,
			occPrev:          v.occState,
			revPrev:          v.reverbState,
			disableOcclusion: v.disableOcclusion,
			disableDoppler:   v.disableDoppler,
			disableReverb:    v.disableReverb,
		})
	}
	s.mu.Unlock()

	// 3. Solve occlusion, Doppler, and reverb blends outside s.mu (zero-alloc SolveInto).
	s.solved = s.solved[:0]
	var occTarget OcclusionResult
	for _, sn := range s.voiceSnapshots {
		res := voiceSolved{v: sn.v, bus: sn.bus}
		if occSolver != nil && raycast != nil && !sn.disableOcclusion {
			occSolver.SolveInto(listenerPos, sn.pos, raycast, &occTarget)
			res.hasOcc = true
			res.occTarget = occTarget
			res.occSmoothed = SmoothOcclusion(sn.occPrev, occTarget, dtSeconds, occHalfLife)
		}
		if dopplerCfg.Factor > 0 && !sn.disableDoppler {
			d := ComputeDopplerPitch(listenerPos, listenerVel, sn.pos, sn.vel, dopplerCfg)
			res.hasDoppler = true
			res.doppler = d
			res.targetRate = sn.baseRate * d
		}
		if reverbActive && !sn.disableReverb {
			targetRev := BlendReverbZones(sn.pos, zones, reverbBase)
			res.hasRev = true
			res.rev = SmoothReverbBlend(sn.revPrev, targetRev, dtSeconds, reverbHalfLife)
		}
		s.solved = append(s.solved, res)
	}

	var listenerRev ReverbBlendResult
	var updateMixerReverb bool
	if reverbActive {
		targetRev := BlendReverbZones(listenerPos, zones, reverbBase)
		listenerRev = SmoothReverbBlend(prevListenerRev, targetRev, dtSeconds, reverbHalfLife)
		updateMixerReverb = true
	}

	// 4. Update Mixer reverb aux bus outside s.mu (graceful fallback on non-DSP hosts).
	if updateMixerReverb && s.mixer != nil {
		s.reverbMu.Lock()
		if !reverbSendEnsured {
			if bus := s.mixer.Bus(reverbBusID); bus != nil && !bus.hasReverbSend() {
				_ = bus.SetReverbSend(1.0)
			}
			s.mu.Lock()
			s.reverbSendEnsured = true
			s.mu.Unlock()
		}
		for i := range s.solved {
			if s.solved[i].hasRev && s.solved[i].bus != nil && s.solved[i].bus.id != MasterBus {
				if !s.solved[i].bus.hasReverbSend() {
					_ = s.solved[i].bus.SetReverbSend(1.0)
				}
				s.solved[i].wetTarget = s.solved[i].bus.wetInput()
			}
		}
		s.mu.Lock()
		needConfig := !s.reverbAppliedInit ||
			math.Abs(listenerRev.Duration-s.lastAppliedDur) > 0.05 ||
			math.Abs(listenerRev.Decay-s.lastAppliedDecay) > 0.05
		needWet := math.Abs(listenerRev.Wet-s.lastAppliedWet) > 1e-3
		s.mu.Unlock()

		if needConfig {
			if err := s.mixer.ConfigureReverb(ReverbConfig{
				Duration: listenerRev.Duration,
				Decay:    listenerRev.Decay,
				Wet:      listenerRev.Wet,
			}); err == nil {
				s.mu.Lock()
				s.reverbAppliedInit = true
				s.lastAppliedDur = listenerRev.Duration
				s.lastAppliedDecay = listenerRev.Decay
				s.lastAppliedWet = listenerRev.Wet
				s.mu.Unlock()
			}
		} else if needWet {
			if err := s.mixer.SetReverbWet(listenerRev.Wet); err == nil {
				s.mu.Lock()
				s.lastAppliedWet = listenerRev.Wet
				s.mu.Unlock()
			}
		}
		s.reverbMu.Unlock()
	}

	// 5. Commit solved per-voice DSP updates under s.mu so chain recycling cannot race.
	s.mu.Lock()
	for _, sr := range s.solved {
		v := sr.v
		if v.done || v.starting {
			continue
		}
		if sr.wetTarget != nil && v.chain != nil {
			v.chain.wetTarget = sr.wetTarget
		}
		if sr.hasRev {
			v.reverbState = sr.rev
			v.reverbDry = sr.rev.Dry
		}
		if sr.hasOcc {
			_ = v.applySmoothedOcclusionLocked(sr.occSmoothed, sr.occTarget)
		} else if sr.hasRev {
			v.refreshGainLocked()
		}
		if sr.hasDoppler && v.source != nil && math.Abs(sr.targetRate-v.appliedRate) > 1e-6 {
			v.source.SetPlaybackRate(sr.targetRate)
			v.appliedRate = sr.targetRate
			v.dopplerRate = sr.doppler
		} else if !sr.hasDoppler && v.source != nil && v.dopplerRate != 1 {
			v.source.SetPlaybackRate(v.baseRate)
			v.appliedRate = v.baseRate
			v.dopplerRate = 1
		}
	}
	if updateMixerReverb {
		s.reverbState = listenerRev
		baseResolved := reverbBase.Resolved()
		stillActive := len(zones) > 0 || !reverbBlendConverged(listenerRev, baseResolved, 1e-4)
		if !stillActive {
			for _, v := range s.voices {
				if v.done || v.starting || !v.positional || v.disableReverb {
					continue
				}
				if !reverbBlendConverged(v.reverbState, baseResolved, 1e-4) {
					stillActive = true
					break
				}
			}
		}
		s.reverbWasActive = stillActive
		if !stillActive {
			baseBlend := ReverbBlendResult{
				Duration: baseResolved.Duration,
				Decay:    baseResolved.Decay,
				Wet:      baseResolved.Wet,
				Dry:      baseResolved.Dry,
			}
			s.reverbState = baseBlend
			for _, v := range s.voices {
				if v.done || v.starting || !v.positional || v.disableReverb {
					continue
				}
				v.reverbState = baseBlend
				v.reverbDry = baseBlend.Dry
				v.refreshGainLocked()
			}
		}
	}
	s.mu.Unlock()
}

func (s *SFX) resetUpdateScratch() {
	clear(s.followTasks)
	s.followTasks = s.followTasks[:0]
	clear(s.followResults)
	s.followResults = s.followResults[:0]
	clear(s.reverbZones)
	s.reverbZones = s.reverbZones[:0]
	clear(s.voiceSnapshots)
	s.voiceSnapshots = s.voiceSnapshots[:0]
	clear(s.solved)
	s.solved = s.solved[:0]
}

func reverbBlendConverged(a ReverbBlendResult, b ReverbZoneParams, eps float64) bool {
	return math.Abs(a.Duration-b.Duration) <= eps &&
		math.Abs(a.Decay-b.Decay) <= eps &&
		math.Abs(a.Wet-b.Wet) <= eps &&
		math.Abs(a.Dry-b.Dry) <= eps
}

// SetListener places the shared listener, normally at the camera. Pass the
// camera's world position, forward direction and up vector each frame. It
// returns ErrUnsupported on a host that cannot position sounds.
func (s *SFX) SetListener(position, forward, up game.Vec3) error {
	s.mu.Lock()
	s.listenerPos = position
	s.listenerFwd = forward
	s.listenerUp = up
	s.hasListener = true
	s.mu.Unlock()

	spatial, ok := s.mixer.host.(SpatialHost)
	if !ok {
		return ErrUnsupported
	}
	return spatial.SetListener(
		[3]float64{position.X, position.Y, position.Z},
		[3]float64{forward.X, forward.Y, forward.Z},
		[3]float64{up.X, up.Y, up.Z},
	)
}

// SetListenerLookAt is SetListener for a camera given by eye and target.
func (s *SFX) SetListenerLookAt(eye, target, up game.Vec3) error {
	f := game.Vec3{X: target.X - eye.X, Y: target.Y - eye.Y, Z: target.Z - eye.Z}
	if n := math.Sqrt(f.X*f.X + f.Y*f.Y + f.Z*f.Z); n > 0 {
		f = game.Vec3{X: f.X / n, Y: f.Y / n, Z: f.Z / n}
	} else {
		f = game.Vec3{Z: -1}
	}
	return s.SetListener(eye, f, up)
}

// SFXStats counts pool activity.
type SFXStats struct {
	Active  int // voices playing now
	Pooled  int // idle pooled chains
	Created int // chains ever created
	Dropped int // plays refused by the limits
	Stolen  int // voices cut off to make room
}

// Stats returns a snapshot of pool counters.
func (s *SFX) Stats() SFXStats {
	s.mu.Lock()
	defer s.mu.Unlock()
	return SFXStats{Active: len(s.voices), Pooled: len(s.freeGain) + len(s.freePan), Created: s.created, Dropped: s.dropped, Stolen: s.stolen}
}

// StopAll ends every voice.
func (s *SFX) StopAll() {
	s.mu.Lock()
	voices := append([]*SFXVoice(nil), s.voices...)
	s.mu.Unlock()
	for _, v := range voices {
		v.Stop()
	}
}
