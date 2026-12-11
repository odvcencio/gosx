package audio

import (
	"errors"
	"fmt"
	"sync"

	"m31labs.dev/gosx/game"
	audiohost "m31labs.dev/gosx/game/audio/host"
)

// ErrNoLoader is returned when a clip needs decoding but the Player has no
// ClipLoader configured.
var ErrNoLoader = errors.New("audio: no ClipLoader configured")

// ClipLoader fetches a clip's raw encoded bytes by URI.
type ClipLoader interface {
	Load(uri string) ([]byte, error)
}

type activeVoice struct {
	source SourceNode
	gain   GainNode
}

// Player registers a game.AudioManifest's clips and buses, decodes clip
// bytes on demand (or eagerly for Preload clips via LoadManifest), and plays
// them through a BusGraph.
type Player struct {
	host   Host
	graph  *BusGraph
	loader ClipLoader

	mu         sync.Mutex
	clips      map[game.AssetID]game.AudioClip
	buffers    map[game.AssetID]Buffer
	bufferURIs map[game.AssetID]string
	clipGens   map[game.AssetID]uint64
	playing    map[string]activeVoice
	nextHandle uint64
}

// initMapsLocked lazily initializes the registration maps, so a Player
// assembled by hand (as some tests do) behaves like NewPlayer's.
func (p *Player) initMapsLocked() {
	if p.clips == nil {
		p.clips = map[game.AssetID]game.AudioClip{}
	}
	if p.buffers == nil {
		p.buffers = map[game.AssetID]Buffer{}
	}
	if p.bufferURIs == nil {
		p.bufferURIs = map[game.AssetID]string{}
	}
	if p.clipGens == nil {
		p.clipGens = map[game.AssetID]uint64{}
	}
	if p.playing == nil {
		p.playing = map[string]activeVoice{}
	}
}

// NewPlayer creates a Player that decodes clips through host and plays them
// through graph. loader may be nil if every clip will be registered through
// RegisterBuffer instead of loaded by URI.
func NewPlayer(host Host, graph *BusGraph, loader ClipLoader) *Player {
	return &Player{
		host:       host,
		graph:      graph,
		loader:     loader,
		clips:      make(map[game.AssetID]game.AudioClip),
		buffers:    make(map[game.AssetID]Buffer),
		bufferURIs: make(map[game.AssetID]string),
		clipGens:   make(map[game.AssetID]uint64),
		playing:    make(map[string]activeVoice),
	}
}

// LoadManifest registers every clip in manifest and decodes every clip
// marked Preload before returning. Call it from a goroutine if the caller
// does not want to block on decoding.
func (p *Player) LoadManifest(manifest game.AudioManifest) error {
	var firstErr error
	for _, clip := range manifest.Clips {
		p.mu.Lock()
		p.initMapsLocked()
		if old, ok := p.clips[clip.ID]; !ok || old.URI != clip.URI {
			// A new source for this ID invalidates the cached buffer and
			// any decode still in flight for the old registration.
			delete(p.buffers, clip.ID)
			delete(p.bufferURIs, clip.ID)
			p.clipGens[clip.ID]++
		}
		p.clips[clip.ID] = clip
		p.mu.Unlock()
		if clip.Preload {
			if _, err := p.ensureBuffer(clip); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}

// RegisterBuffer registers an already-decoded buffer for clip directly,
// skipping ClipLoader/DecodeAudioData. Useful for procedurally generated
// clips or tests.
func (p *Player) RegisterBuffer(clip game.AudioClip, buffer Buffer) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.initMapsLocked()
	if old, ok := p.clips[clip.ID]; !ok || old.URI != clip.URI {
		p.clipGens[clip.ID]++
	}
	p.clips[clip.ID] = clip
	p.buffers[clip.ID] = buffer
	p.bufferURIs[clip.ID] = clip.URI
}

func (p *Player) ensureBuffer(clip game.AudioClip) (Buffer, error) {
	p.mu.Lock()
	p.initMapsLocked()
	if buffer, ok := p.buffers[clip.ID]; ok && p.bufferURIs[clip.ID] == clip.URI {
		p.mu.Unlock()
		return buffer, nil
	}
	gen := p.clipGens[clip.ID]
	p.mu.Unlock()
	if p.loader == nil {
		return nil, ErrNoLoader
	}
	data, err := p.loader.Load(clip.URI)
	if err != nil {
		return nil, err
	}
	buffer, err := p.host.DecodeAudioData(data)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.initMapsLocked()
	if current, ok := p.clips[clip.ID]; ok && current.URI != clip.URI {
		// The registration moved to a new source while this decode ran;
		// the caller keeps its snapshot, but nothing stale is published.
		return buffer, nil
	}
	if p.clipGens[clip.ID] != gen {
		return buffer, nil
	}
	if existing, ok := p.buffers[clip.ID]; ok && p.bufferURIs[clip.ID] == clip.URI {
		return existing, nil
	}
	p.buffers[clip.ID] = buffer
	p.bufferURIs[clip.ID] = clip.URI
	return buffer, nil
}

// Play starts playback immediately (at the host's current audio-clock time)
// and returns a handle Stop can use.
func (p *Player) Play(playback game.AudioPlayback) (string, error) {
	return p.ScheduleAt(playback, p.host.CurrentTime())
}

// ScheduleAt starts playback at host audio-clock time at, in the same units
// as Host.CurrentTime — useful for sample-accurate scheduling of the next
// note or beat ahead of when it needs to be audible.
func (p *Player) ScheduleAt(playback game.AudioPlayback, at float64) (string, error) {
	p.mu.Lock()
	clip, ok := p.clips[playback.Clip]
	p.mu.Unlock()
	if !ok {
		return "", fmt.Errorf("audio: unknown clip %q", playback.Clip)
	}
	buffer, err := p.ensureBuffer(clip)
	if err != nil {
		return "", err
	}

	source := p.host.CreateSource(buffer)
	source.SetPlaybackRate(firstNonZero(playback.Rate, clip.Rate, 1))
	loop := playback.Loop || clip.Loop
	source.SetLoop(loop)

	gain := p.host.CreateGain()
	gain.SetGain(firstNonZero(playback.Volume, clip.Volume, 1))

	dest := p.graph.MasterInput()
	if busID := firstNonEmpty(playback.Bus, clip.Bus); busID != "" {
		if bus := p.graph.Bus(busID); bus != nil {
			dest = bus.Input()
		}
	}
	source.Connect(gain)
	gain.Connect(dest)

	// Reserve the handle under the lock: an explicit handle must not
	// silently take over a live voice, and a generated one must skip names
	// a caller already claimed (an explicit "voice-1" included).
	handle := playback.Handle
	p.mu.Lock()
	p.initMapsLocked()
	if handle == "" {
		for {
			p.nextHandle++
			handle = fmt.Sprintf("voice-%d", p.nextHandle)
			if _, taken := p.playing[handle]; !taken {
				break
			}
		}
	} else if _, taken := p.playing[handle]; taken {
		p.mu.Unlock()
		source.Disconnect()
		gain.Disconnect()
		return "", fmt.Errorf("audio: handle %q is already playing", handle)
	}
	p.playing[handle] = activeVoice{source: source, gain: gain}
	p.mu.Unlock()

	source.OnEnded(func() {
		p.mu.Lock()
		// Only the owning source may retire the handle: a stale voice that
		// ended late must not unregister the voice that replaced it.
		if current, ok := p.playing[handle]; ok && current.source == source {
			delete(p.playing, handle)
		}
		p.mu.Unlock()
		source.Disconnect()
		gain.Disconnect()
	})

	source.Start(at)
	return handle, nil
}

// Stop ends playback for handle immediately. Stopping an unknown or already-
// finished handle is a no-op.
func (p *Player) Stop(handle string) {
	p.mu.Lock()
	voice, ok := p.playing[handle]
	p.mu.Unlock()
	if !ok {
		return
	}
	voice.source.Stop(p.host.CurrentTime())
}

// FadeOut lowers the voice for handle to silence over seconds and stops it
// when the fade ends, so music can end without a click: a band that must be
// quiet by the snap fades in a third of a second instead of cutting off. A
// host whose gain cannot be automated stops the voice at once. Seconds of
// zero or less, an unknown handle or a finished one behave as Stop.
func (p *Player) FadeOut(handle string, seconds float64) {
	p.mu.Lock()
	voice, ok := p.playing[handle]
	p.mu.Unlock()
	if !ok {
		return
	}
	now := p.host.CurrentTime()
	if seconds > 0 {
		if gain, ok := voice.gain.(AutomatedGainNode); ok {
			param := gain.Gain()
			if param.HoldAt(now) == nil && param.LinearRamp(0, now+seconds) == nil {
				voice.source.Stop(now + seconds)
				return
			}
		}
		// A target ramp settles to about 2 % of the start in four time
		// constants.
		if audiohost.SetGainTarget(voice.gain, 0, now, seconds/4) == nil {
			voice.source.Stop(now + seconds)
			return
		}
	}
	voice.source.Stop(now)
}

// StopAll ends every currently playing voice.
func (p *Player) StopAll() {
	p.mu.Lock()
	handles := make([]string, 0, len(p.playing))
	for handle := range p.playing {
		handles = append(handles, handle)
	}
	p.mu.Unlock()
	for _, handle := range handles {
		p.Stop(handle)
	}
}

// Playing reports how many voices are currently active.
func (p *Player) Playing() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.playing)
}

// Unlock resumes a suspended host audio context. Call it from inside a user
// gesture handler (a click or key handler) — every modern browser starts an
// AudioContext suspended until one fires.
func (p *Player) Unlock() error {
	if p.host.State() != "suspended" {
		return nil
	}
	return p.host.Resume()
}

func firstNonZero(values ...float64) float64 {
	for _, v := range values {
		if v != 0 {
			return v
		}
	}
	return 0
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}
