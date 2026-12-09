package opengame

import (
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"sync"
	"time"
)

// Feature is the runtime feature a page requires to opt in.
const Feature = "opengame"

// Env is what the platform says about this page.
type Env struct {
	// Embedded is true when the page runs inside a frame (or the SDK is
	// injected). It is known at once.
	Embedded bool `json:"embedded"`
	// Connected is true once the SDK reached an OpenGame page. A frame that
	// is not OpenGame stays false.
	Connected bool `json:"connected"`
	// Preview is true on the owner's private preview.
	Preview    bool     `json:"preview"`
	SDKVersion string   `json:"sdkVersion"`
	Services   []string `json:"capabilities"`
}

// Has reports whether the page offers a service ("identity", "leaderboards",
// "analytics", "external-links", "avatar").
func (e Env) Has(service string) bool {
	for _, s := range e.Services {
		if s == service {
			return true
		}
	}
	return false
}

// Player is who is playing. Every field is empty for a guest, for an account
// with no handle, and in a private preview.
type Player struct {
	// ID is scoped to this game. It is empty for a guest on OpenGame today;
	// check it before using it as a key.
	ID string
	// Handle is the name the player chose on OpenGame, 20 characters at most,
	// with letters, digits, "_" and "-". Empty means keep the game's default.
	Handle   string
	OGNumber int
	SignedIn bool
	// Avatar is the player's OG recipe as the SDK sent it, or nil.
	Avatar json.RawMessage
}

// Host is the browser side. The js build wraps window.__gosx.opengame; a test
// supplies a fake. Every method returns at once.
type Host interface {
	// Open starts the session and returns at once. The host reports through
	// sink, now or later and from any goroutine: "active" ("true" when this
	// page can talk to OpenGame, "false" when every call is a no-op), "env",
	// "player", "pause", "mute" and "fullscreen", each with a JSON payload. A
	// Host that is also a Requester reports "result" as well.
	Open(sink func(kind, payload string))
	// Ready tells the platform the game is playable.
	Ready()
	// Fullscreen asks the page to take fullscreen; true means sent.
	Fullscreen() bool
	// Track sends one validated event; true means sent.
	Track(name, propsJSON string) bool
}

// Errors from Track, SubmitScore and UnlockAchievement.
var (
	// ErrUnavailable means the page cannot talk to OpenGame: the game runs
	// outside it, or the host could not send.
	ErrUnavailable = errors.New("opengame: not running inside OpenGame")
	// ErrInvalidEvent means Track was given a name or a property the SDK
	// refuses.
	ErrInvalidEvent = errors.New("opengame: invalid event")
	// ErrRateLimited means too much was sent too fast: more than the SDK's
	// events a minute for Track, or 64 unanswered requests for SubmitScore
	// and UnlockAchievement.
	ErrRateLimited = errors.New("opengame: rate limited")
)

// SDK limits for Track (README, "Events"; SDK errors invalid_event and
// rate_limited).
const (
	MaxEventNameLen  = 48
	MaxEventBytes    = 1024
	MaxEventsPerMin  = 600
	rateWindow       = time.Minute
	maxSubscriptions = 64
)

var eventName = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

// allowedProps is the SDK's property allowlist.
var allowedProps = map[string]bool{
	"level": true, "mode": true, "difficulty": true, "score": true, "duration_ms": true,
	"result": true, "step": true, "board": true, "fps": true, "heap_mb": true, "sample_rate": true,
}

// Adapter is one OpenGame session over a Host. It is safe for concurrent use.
type Adapter struct {
	host Host
	now  func() time.Time
	// after starts a timer and returns its stop function; nil means the real
	// clock. Tests replace it.
	after func(d time.Duration, f func()) (stop func() bool)

	mu         sync.Mutex
	opened     bool
	answered   bool // the host has said whether the page can talk to OpenGame
	active     bool
	readyAsked bool
	env        Env
	player     Player
	paused     bool
	muted      bool
	full       bool
	pauseSubs  subs[bool]
	muteSubs   subs[bool]
	playerSubs subs[Player]
	fullSubs   subs[bool]
	events     []time.Time

	nextRequest int
	pending     map[int]pendingRequest
}

// New returns an Adapter over host. A nil host gives an adapter whose every
// call is a no-op.
func New(host Host) *Adapter {
	return &Adapter{host: host, now: time.Now}
}

// Init starts the session. It returns at once and may be called more than
// once; only the first call does anything. Call it at engine start, before the
// heavy loads, so the player arrives while the game loads.
func (a *Adapter) Init() {
	a.mu.Lock()
	if a.opened {
		a.mu.Unlock()
		return
	}
	a.opened = true
	host := a.host
	a.mu.Unlock()
	if host == nil {
		return
	}
	host.Open(a.deliver)
}

// Active reports whether the page can talk to OpenGame: Init ran and the page
// is inside a frame. It is false until the host says so.
func (a *Adapter) Active() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.active
}

// Env returns what the platform has said about this page so far.
func (a *Adapter) Env() Env {
	a.mu.Lock()
	defer a.mu.Unlock()
	e := a.env
	e.Services = append([]string(nil), e.Services...)
	return e
}

// Ready tells the platform the game is playable. Call it on the first frame
// the player can act in (the menu is interactive), not at load. Only the
// first call reaches the platform.
func (a *Adapter) Ready() {
	a.mu.Lock()
	if a.readyAsked {
		a.mu.Unlock()
		return
	}
	a.readyAsked = true
	host, active := a.host, a.active
	a.mu.Unlock()
	if host != nil && active {
		host.Ready()
	}
}

// Paused reports whether the page has paused the game.
func (a *Adapter) Paused() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.paused
}

// HostMuted reports whether the game must be silent: the page's mute button is
// on, or the SDK has not yet settled, or the browser side has not yet said
// whether this page is inside OpenGame. It is false in a page outside OpenGame
// and in a native build.
func (a *Adapter) HostMuted() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.mutedLocked()
}

func (a *Adapter) mutedLocked() bool {
	return a.muted || (a.opened && a.host != nil && !a.answered)
}

// Player returns the current player and whether the platform has sent one.
func (a *Adapter) Player() (Player, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.player, a.playerSet()
}

func (a *Adapter) playerSet() bool { return a.playerSubs.seen }

// Fullscreen reports whether the page is fullscreen.
func (a *Adapter) Fullscreen() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.full
}

// OnPause calls f whenever the page's pause state changes. The return value
// cancels the subscription. Read the current state with Paused.
func (a *Adapter) OnPause(f func(paused bool)) (cancel func()) { return a.subscribePause(f) }

// OnHostMute calls f whenever HostMuted changes.
func (a *Adapter) OnHostMute(f func(muted bool)) (cancel func()) { return a.subscribeMute(f) }

// OnPlayerChange calls f whenever the player changes (the SDK sends the first
// player while the game loads, and again after a sign-in).
func (a *Adapter) OnPlayerChange(f func(Player)) (cancel func()) { return a.subscribePlayer(f) }

// OnFullscreen calls f when the page enters or leaves fullscreen.
func (a *Adapter) OnFullscreen(f func(active bool)) (cancel func()) { return a.subscribeFull(f) }

// RequestFullscreen asks the OpenGame page to take fullscreen. Call it from
// the player's click or key press. It returns true when the request was sent,
// and false outside OpenGame, where the game keeps its own fullscreen control.
func (a *Adapter) RequestFullscreen() bool {
	a.mu.Lock()
	host, active := a.host, a.active
	a.mu.Unlock()
	if host == nil || !active {
		return false
	}
	return host.Fullscreen()
}

// Track sends an analytics event. Names are lowercase letters, digits and
// underscores, starting with a letter, 48 characters at most. props may use
// only level, mode, difficulty, score, duration_ms, result, step, board, fps,
// heap_mb and sample_rate, with string or finite number values; the name and
// properties together take 1,024 bytes. The adapter allows 600 events a
// minute. The platform measures plays and play time itself: do not track them.
func (a *Adapter) Track(name string, props map[string]any) error {
	raw, err := checkEvent(name, props)
	if err != nil {
		return err
	}
	a.mu.Lock()
	host, active := a.host, a.active
	if host == nil || !active {
		a.mu.Unlock()
		return ErrUnavailable
	}
	now := a.now()
	keep := a.events[:0]
	for _, t := range a.events {
		if now.Sub(t) < rateWindow {
			keep = append(keep, t)
		}
	}
	a.events = keep
	if len(a.events) >= MaxEventsPerMin {
		a.mu.Unlock()
		return ErrRateLimited
	}
	a.events = append(a.events, now)
	a.mu.Unlock()
	if !host.Track(name, raw) {
		return ErrUnavailable
	}
	return nil
}

func checkEvent(name string, props map[string]any) (string, error) {
	if len(name) == 0 || len(name) > MaxEventNameLen || !eventName.MatchString(name) {
		return "", ErrInvalidEvent
	}
	clean := make(map[string]any, len(props))
	for k, v := range props {
		if !allowedProps[k] {
			return "", ErrInvalidEvent
		}
		switch x := v.(type) {
		case string:
			clean[k] = x
		case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32:
			clean[k] = x
		case float64:
			if math.IsNaN(x) || math.IsInf(x, 0) {
				return "", ErrInvalidEvent
			}
			clean[k] = x
		default:
			return "", ErrInvalidEvent
		}
	}
	raw, err := json.Marshal(clean)
	if err != nil || len(name)+len(raw) > MaxEventBytes {
		return "", ErrInvalidEvent
	}
	return string(raw), nil
}

// deliver takes one report from the host.
func (a *Adapter) deliver(kind, payload string) {
	switch kind {
	case "active":
		a.mu.Lock()
		before := a.mutedLocked()
		a.answered = true
		a.active = payload == "true"
		after := a.mutedLocked()
		ask, host, active := a.readyAsked, a.host, a.active
		var cbs []func(bool)
		if before != after {
			cbs = a.muteSubs.mark(after)
		}
		a.mu.Unlock()
		for _, f := range cbs {
			f(after)
		}
		if active && ask && host != nil {
			host.Ready()
		}
	case "env":
		var e Env
		if json.Unmarshal([]byte(payload), &e) == nil {
			a.mu.Lock()
			a.env = e
			a.mu.Unlock()
		}
	case "player":
		if p, ok := parsePlayer(payload); ok {
			a.mu.Lock()
			a.player = p
			cbs := a.playerSubs.mark(p)
			a.mu.Unlock()
			for _, f := range cbs {
				f(p)
			}
		}
	case "pause":
		a.setBool(payload, func() *bool { return &a.paused }, &a.pauseSubs)
	case "mute":
		a.setMute(payload)
	case "fullscreen":
		a.setBool(payload, func() *bool { return &a.full }, &a.fullSubs)
	case "result":
		a.answer(payload)
	}
}

func (a *Adapter) setMute(payload string) {
	var v bool
	if json.Unmarshal([]byte(payload), &v) != nil {
		return
	}
	a.mu.Lock()
	before := a.mutedLocked()
	a.muted = v
	after := a.mutedLocked()
	var cbs []func(bool)
	if before != after {
		cbs = a.muteSubs.mark(after)
	}
	a.mu.Unlock()
	for _, f := range cbs {
		f(after)
	}
}

func (a *Adapter) setBool(payload string, field func() *bool, s *subs[bool]) {
	var v bool
	if json.Unmarshal([]byte(payload), &v) != nil {
		return
	}
	a.mu.Lock()
	p := field()
	changed := *p != v
	*p = v
	var cbs []func(bool)
	if changed {
		cbs = s.mark(v)
	}
	a.mu.Unlock()
	for _, f := range cbs {
		f(v)
	}
}

func parsePlayer(payload string) (Player, bool) {
	var raw struct {
		ID       *string         `json:"id"`
		Handle   *string         `json:"handle"`
		OGNumber *float64        `json:"ogNumber"`
		SignedIn bool            `json:"signedIn"`
		Avatar   json.RawMessage `json:"avatar"`
	}
	if json.Unmarshal([]byte(payload), &raw) != nil {
		return Player{}, false
	}
	p := Player{SignedIn: raw.SignedIn}
	if raw.ID != nil {
		p.ID = *raw.ID
	}
	if raw.Handle != nil {
		p.Handle = *raw.Handle
	}
	if raw.OGNumber != nil {
		p.OGNumber = int(*raw.OGNumber)
	}
	if len(raw.Avatar) > 0 && string(raw.Avatar) != "null" {
		p.Avatar = append(json.RawMessage(nil), raw.Avatar...)
	}
	return p, true
}

// subs is a list of subscribers. mark returns the callbacks to run, under the
// adapter's lock, and records that a value has been seen.
type subs[T any] struct {
	next int
	list map[int]func(T)
	seen bool
}

func (s *subs[T]) mark(T) []func(T) {
	s.seen = true
	out := make([]func(T), 0, len(s.list))
	for i := 0; i < s.next; i++ {
		if f, ok := s.list[i]; ok {
			out = append(out, f)
		}
	}
	return out
}

func (a *Adapter) subscribePause(f func(bool)) func()    { return subscribe(a, &a.pauseSubs, f) }
func (a *Adapter) subscribeMute(f func(bool)) func()     { return subscribe(a, &a.muteSubs, f) }
func (a *Adapter) subscribePlayer(f func(Player)) func() { return subscribe(a, &a.playerSubs, f) }
func (a *Adapter) subscribeFull(f func(bool)) func()     { return subscribe(a, &a.fullSubs, f) }

func subscribe[T any](a *Adapter, s *subs[T], f func(T)) func() {
	if f == nil {
		return func() {}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if s.list == nil {
		s.list = map[int]func(T){}
	}
	if len(s.list) >= maxSubscriptions {
		return func() {}
	}
	id := s.next
	s.next++
	s.list[id] = f
	return func() {
		a.mu.Lock()
		delete(s.list, id)
		a.mu.Unlock()
	}
}
