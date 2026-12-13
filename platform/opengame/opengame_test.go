package opengame

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeHost records calls and lets a test speak as the browser.
type fakeHost struct {
	mu      sync.Mutex
	sink    func(kind, payload string)
	opens   int
	readies int
	fulls   int
	tracks  []string
	// activeOnOpen is what Open reports at once; "" reports nothing.
	activeOnOpen string
	// openEmits are sent inside Open, the way the browser chunk does.
	openEmits [][2]string
}

func (f *fakeHost) Open(sink func(kind, payload string)) {
	f.mu.Lock()
	f.opens++
	f.sink = sink
	active, emits := f.activeOnOpen, f.openEmits
	f.mu.Unlock()
	for _, e := range emits {
		sink(e[0], e[1])
	}
	if active != "" {
		sink("active", active)
	}
}
func (f *fakeHost) Ready()           { f.mu.Lock(); f.readies++; f.mu.Unlock() }
func (f *fakeHost) Fullscreen() bool { f.mu.Lock(); f.fulls++; f.mu.Unlock(); return true }
func (f *fakeHost) Track(name, props string) bool {
	f.mu.Lock()
	f.tracks = append(f.tracks, name+" "+props)
	f.mu.Unlock()
	return true
}
func (f *fakeHost) say(kind, payload string) { f.sink(kind, payload) }

func inFrame() *fakeHost { return &fakeHost{activeOnOpen: "true"} }

func TestReadyReachesThePlatformOnce(t *testing.T) {
	h := inFrame()
	a := New(h)
	a.Init()
	a.Ready()
	a.Ready()
	a.Ready()
	if h.readies != 1 {
		t.Fatalf("ready reached the host %d times, want 1", h.readies)
	}
}

func TestReadyBeforeTheHostIsActiveIsSentWhenItBecomesActive(t *testing.T) {
	h := &fakeHost{}
	a := New(h)
	a.Init()
	a.Ready() // chunk not attached yet
	if h.readies != 0 {
		t.Fatalf("ready sent before the host was active")
	}
	h.say("active", "true")
	h.say("active", "true") // a repeat must not send it again... the host guards it too
	if h.readies < 1 {
		t.Fatalf("ready never reached the host")
	}
}

func TestInitDoesNotBlockAndIsSingleShot(t *testing.T) {
	h := &fakeHost{} // never answers
	a := New(h)
	done := make(chan struct{})
	go func() {
		a.Init()
		a.Init()
		a.Ready()
		a.RequestFullscreen()
		_ = a.Track("x", nil)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("a call waited on a platform that never answered")
	}
	if h.opens != 1 {
		t.Fatalf("Open ran %d times, want 1", h.opens)
	}
	if a.Active() || a.Paused() {
		t.Fatal("an unanswered platform must not hold the game paused or report itself active")
	}
	// Until the browser side says whether this page is inside OpenGame, the
	// game stays silent, so no sound starts ahead of the page's mute.
	if !a.HostMuted() {
		t.Fatal("audio is allowed before the host has answered")
	}
}

func TestMuteReleasesWhenTheHostSaysItIsNotInOpenGame(t *testing.T) {
	h := &fakeHost{}
	a := New(h)
	var got []bool
	a.OnHostMute(func(m bool) { got = append(got, m) })
	a.Init()
	if !a.HostMuted() {
		t.Fatal("not held muted before the host answered")
	}
	h.say("active", "false")
	if a.HostMuted() || len(got) != 2 || got[0] != true || got[1] {
		t.Fatalf("muted %v callbacks %v, want [true false]: Init mutes while awaiting the host, then the inactive answer releases", a.HostMuted(), got)
	}
}

func TestNoopOutsideAFrame(t *testing.T) {
	for name, a := range map[string]*Adapter{
		"nil host":      New(nil),
		"inactive host": New(&fakeHost{activeOnOpen: "false"}),
	} {
		a.Init()
		a.Ready()
		if a.Active() {
			t.Errorf("%s: active", name)
		}
		if a.RequestFullscreen() {
			t.Errorf("%s: fullscreen request claimed to be sent", name)
		}
		if err := a.Track("level_start", map[string]any{"level": 1}); err != ErrUnavailable {
			t.Errorf("%s: Track = %v, want ErrUnavailable", name, err)
		}
		if a.Paused() || a.HostMuted() {
			t.Errorf("%s: held paused or muted", name)
		}
	}
	pending := New(&fakeHost{})
	pending.Init()
	pending.Ready()
	if pending.RequestFullscreen() || pending.Active() {
		t.Error("never answered: acted before the host was active")
	}
	h := &fakeHost{activeOnOpen: "false"}
	a := New(h)
	a.Init()
	a.Ready()
	if h.readies != 0 || h.fulls != 0 || len(h.tracks) != 0 {
		t.Fatalf("a no-op adapter reached the host: ready %d, fullscreen %d, tracks %v", h.readies, h.fulls, h.tracks)
	}
}

func TestPauseCallbackIsDeliveredOnChangeOnly(t *testing.T) {
	h := inFrame()
	a := New(h)
	var got []bool
	cancel := a.OnPause(func(p bool) { got = append(got, p) })
	a.Init()
	h.say("pause", "true")
	h.say("pause", "true")
	h.say("pause", "false")
	if len(got) != 2 || !got[0] || got[1] {
		t.Fatalf("pause callbacks = %v, want [true false]", got)
	}
	if a.Paused() {
		t.Fatal("Paused() true after resume")
	}
	cancel()
	h.say("pause", "true")
	if len(got) != 2 {
		t.Fatalf("a cancelled subscription still fired: %v", got)
	}
}

func TestMuteFollowsTheHostAndHoldsUntilInitSettles(t *testing.T) {
	// The browser chunk reports muted at once inside a frame, then the page's
	// own choice once init settles.
	h := &fakeHost{activeOnOpen: "true", openEmits: [][2]string{{"mute", "true"}}}
	a := New(h)
	var got []bool
	a.OnHostMute(func(m bool) { got = append(got, m) })
	a.Init()
	if !a.HostMuted() {
		t.Fatal("not muted inside a frame before init settles")
	}
	got = nil
	h.say("mute", "true") // a repeat is not a change
	if len(got) != 0 {
		t.Fatalf("a repeated mute was delivered: %v", got)
	}
	got = []bool{true}
	h.say("mute", "false")
	if a.HostMuted() {
		t.Fatal("still muted after the host said unmute")
	}
	h.say("mute", "true")
	if !a.HostMuted() {
		t.Fatal("host mute not applied")
	}
	if len(got) != 3 || !got[0] || got[1] || !got[2] {
		t.Fatalf("mute callbacks = %v, want [true false true]", got)
	}
}

func TestPlayerArrivesWithNullsAndHandle(t *testing.T) {
	h := inFrame()
	a := New(h)
	var seen []Player
	a.OnPlayerChange(func(p Player) { seen = append(seen, p) })
	a.Init()
	if _, ok := a.Player(); ok {
		t.Fatal("a player before the platform sent one")
	}
	h.say("player", `{"id":null,"handle":null,"ogNumber":null,"signedIn":false,"avatar":null}`)
	h.say("player", `{"id":"p1","handle":"dev_1","ogNumber":7,"signedIn":true,"avatar":{"seed":1,"palette":"x"}}`)
	if len(seen) != 2 {
		t.Fatalf("player callbacks = %d, want 2", len(seen))
	}
	if seen[0].Handle != "" || seen[0].ID != "" || seen[0].SignedIn {
		t.Fatalf("guest = %+v", seen[0])
	}
	p, ok := a.Player()
	if !ok || p.Handle != "dev_1" || p.ID != "p1" || p.OGNumber != 7 || !p.SignedIn || !strings.Contains(string(p.Avatar), `"seed":1`) {
		t.Fatalf("player = %+v ok=%v", p, ok)
	}
	h.say("player", `not json`)
	if len(seen) != 2 {
		t.Fatal("a malformed player was delivered")
	}
}

func TestEnv(t *testing.T) {
	h := inFrame()
	a := New(h)
	a.Init()
	h.say("env", `{"embedded":true,"connected":true,"preview":true,"sdkVersion":"0.5.1","capabilities":["identity","analytics"]}`)
	e := a.Env()
	if !e.Embedded || !e.Connected || !e.Preview || e.SDKVersion != "0.5.1" || !e.Has("analytics") || e.Has("leaderboards") {
		t.Fatalf("env = %+v", e)
	}
	e.Services[0] = "changed"
	if a.Env().Services[0] != "identity" {
		t.Fatal("Env returned the adapter's own slice")
	}
}

func TestFullscreenRequestAndEvent(t *testing.T) {
	h := inFrame()
	a := New(h)
	var got []bool
	a.OnFullscreen(func(v bool) { got = append(got, v) })
	a.Init()
	if !a.RequestFullscreen() || h.fulls != 1 {
		t.Fatalf("fullscreen request not sent (calls %d)", h.fulls)
	}
	h.say("fullscreen", "true")
	if !a.Fullscreen() || len(got) != 1 || !got[0] {
		t.Fatalf("fullscreen state %v callbacks %v", a.Fullscreen(), got)
	}
}

func TestTrackLimits(t *testing.T) {
	h := inFrame()
	a := New(h)
	a.Init()
	if err := a.Track("wave_cleared", map[string]any{"level": 14, "duration_ms": 81234.5, "mode": "coop"}); err != nil {
		t.Fatalf("valid event refused: %v", err)
	}
	var props map[string]any
	if err := json.Unmarshal([]byte(strings.SplitN(h.tracks[0], " ", 2)[1]), &props); err != nil || props["mode"] != "coop" {
		t.Fatalf("props not forwarded: %q", h.tracks[0])
	}
	bad := map[string]map[string]any{
		"Wave":                  nil,
		"1wave":                 nil,
		"":                      nil,
		strings.Repeat("a", 49): nil,
		"ok_name":               {"email": "x"},
		"ok_name2":              {"level": []int{1}},
		"ok_name3":              {"mode": strings.Repeat("m", 2000)},
	}
	for name, props := range bad {
		if err := a.Track(name, props); err != ErrInvalidEvent {
			t.Errorf("Track(%q, %v) = %v, want ErrInvalidEvent", name, props, err)
		}
	}
	if err := a.Track(strings.Repeat("a", 48), nil); err != nil {
		t.Errorf("48-character name refused: %v", err)
	}
	if len(h.tracks) != 2 {
		t.Fatalf("host got %d events, want 2 (invalid ones must not reach it)", len(h.tracks))
	}
}

func TestTrackRateLimit(t *testing.T) {
	h := inFrame()
	a := New(h)
	clock := time.Unix(1000, 0)
	a.now = func() time.Time { return clock }
	a.Init()
	for i := 0; i < MaxEventsPerMin; i++ {
		if err := a.Track("tick", nil); err != nil {
			t.Fatalf("event %d: %v", i, err)
		}
	}
	if err := a.Track("tick", nil); err != ErrRateLimited {
		t.Fatalf("event 601 = %v, want ErrRateLimited", err)
	}
	clock = clock.Add(61 * time.Second)
	if err := a.Track("tick", nil); err != nil {
		t.Fatalf("after the window: %v", err)
	}
}

func TestPackageFunctionsAreNoopsWithoutAHost(t *testing.T) {
	if platformHost() != nil {
		t.Skip("this build has a browser host")
	}
	Init()
	Ready()
	if Active() || Paused() || HostMuted() || RequestFullscreen() || CurrentEnv().Connected {
		t.Fatal("package-level adapter is not a no-op without a host")
	}
	cancel := OnPause(func(bool) {})
	cancel()
	if _, ok := CurrentPlayer(); ok {
		t.Fatal("player without a host")
	}
	if err := Track("a", nil); err != ErrUnavailable {
		t.Fatalf("Track = %v", err)
	}
}

func TestMuteSubscribersSeeStartupMuteBeforeHostAnswers(t *testing.T) {
	h := &fakeHost{} // answers nothing until told
	a := New(h)
	var got []bool
	var agree []bool
	a.OnHostMute(func(m bool) {
		got = append(got, m)
		agree = append(agree, a.HostMuted() == m)
	})
	a.Init()
	if !a.HostMuted() {
		t.Fatal("not muted while awaiting the host")
	}
	h.say("active", "false")
	if len(got) != 2 || got[0] != true || got[1] != false {
		t.Fatalf("callbacks = %v, want [true false]", got)
	}
	for i, ok := range agree {
		if !ok {
			t.Fatalf("callback %d value %v disagrees with HostMuted() at delivery", i, got[i])
		}
	}
}
