package opengame

import (
	"errors"
	"math"
	"strings"
	"testing"
	"time"
)

// askingHost is a fakeHost that also carries requests with answers.
type askingHost struct {
	*fakeHost
	asked  []asked
	refuse bool
	// answerInside makes Request deliver its answer before it returns.
	answerInside string
}

type asked struct {
	id       int
	op, args string
}

func (h *askingHost) Request(id int, op, args string) bool {
	if h.refuse {
		return false
	}
	h.asked = append(h.asked, asked{id, op, args})
	if h.answerInside != "" {
		h.answer(id, h.answerInside)
	}
	return true
}

func (h *askingHost) answer(id int, result string) {
	h.say("result", `{"id":`+itoa(id)+`,"result":`+result+`}`)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for ; n > 0; n /= 10 {
		b = append([]byte{byte('0' + n%10)}, b...)
	}
	return string(b)
}

func asking() (*askingHost, *Adapter) {
	h := &askingHost{fakeHost: inFrame()}
	a := New(h)
	a.Init()
	return h, a
}

func TestSubmitScoreSendsTheBoardScoreAndMetaAndDeliversTheAnswer(t *testing.T) {
	h, a := asking()
	var got []Result
	err := a.SubmitScore("high_score", 4120, map[string]any{"mode": "campaign", "level": "3", "duration_ms": 412000, "accuracy": 0.62}, func(r Result) { got = append(got, r) })
	if err != nil {
		t.Fatalf("SubmitScore: %v", err)
	}
	if len(h.asked) != 1 || h.asked[0].op != "board.submit" {
		t.Fatalf("asked = %+v, want one board.submit", h.asked)
	}
	want := `{"key":"high_score","meta":{"accuracy":0.62,"duration_ms":412000,"level":"3","mode":"campaign"},"score":4120}`
	if h.asked[0].args != want {
		t.Fatalf("args = %s\nwant   %s", h.asked[0].args, want)
	}
	if len(got) != 0 {
		t.Fatal("the answer was delivered before the platform gave one")
	}
	h.answer(h.asked[0].id, `{"ok":true,"value":{"score":4120,"state":"ok","best":true,"preview":false}}`)
	if len(got) != 1 || !got[0].OK || got[0].Error != "" || !strings.Contains(string(got[0].Value), `"best":true`) {
		t.Fatalf("answer = %+v", got)
	}
	// A repeated answer is not delivered twice.
	h.answer(h.asked[0].id, `{"ok":true,"value":null}`)
	if len(got) != 1 {
		t.Fatalf("the answer was delivered %d times, want 1", len(got))
	}
}

func TestSubmitScoreWithoutMetaSendsNone(t *testing.T) {
	h, a := asking()
	if err := a.SubmitScore("rounds", 14, nil, nil); err != nil {
		t.Fatalf("SubmitScore: %v", err)
	}
	if got, want := h.asked[0].args, `{"key":"rounds","score":14}`; got != want {
		t.Fatalf("args = %s, want %s", got, want)
	}
	// No callback: the answer is dropped without a panic.
	h.answer(h.asked[0].id, `{"ok":true,"value":null}`)
}

func TestUnlockAchievementDeliversARefusalAsAResult(t *testing.T) {
	h, a := asking()
	var got []Result
	if err := a.UnlockAchievement("level_clear", func(r Result) { got = append(got, r) }); err != nil {
		t.Fatalf("UnlockAchievement: %v", err)
	}
	if len(h.asked) != 1 || h.asked[0].op != "achievements.unlock" || h.asked[0].args != `{"id":"level_clear"}` {
		t.Fatalf("asked = %+v", h.asked)
	}
	h.answer(h.asked[0].id, `{"ok":false,"error":"unavailable_in_preview","reason":"Achievements work in a published game only."}`)
	if len(got) != 1 || got[0].OK || got[0].Error != "unavailable_in_preview" || got[0].Reason == "" {
		t.Fatalf("answer = %+v", got)
	}
}

func TestAnAnswerGivenInsideTheRequestStillReachesTheCaller(t *testing.T) {
	h, a := asking()
	h.answerInside = `{"ok":true,"value":null}`
	calls := 0
	if err := a.UnlockAchievement("first_win", func(Result) { calls++ }); err != nil {
		t.Fatalf("UnlockAchievement: %v", err)
	}
	if calls != 1 {
		t.Fatalf("the callback ran %d times, want 1", calls)
	}
}

func TestRequestsAreRefusedBeforeTheyLeave(t *testing.T) {
	h, a := asking()
	long := strings.Repeat("a", 49)
	cases := []struct {
		name string
		call func() error
	}{
		{"empty board", func() error { return a.SubmitScore("", 1, nil, nil) }},
		{"board with a capital", func() error { return a.SubmitScore("Rounds", 1, nil, nil) }},
		{"board starting with a digit", func() error { return a.SubmitScore("1st", 1, nil, nil) }},
		{"board over 48 characters", func() error { return a.SubmitScore(long, 1, nil, nil) }},
		{"score not a number", func() error { return a.SubmitScore("rounds", math.NaN(), nil, nil) }},
		{"score infinite", func() error { return a.SubmitScore("rounds", math.Inf(1), nil, nil) }},
		{"meta key not allowed", func() error { return a.SubmitScore("rounds", 1, map[string]any{"email": "x"}, nil) }},
		{"meta level as a number", func() error { return a.SubmitScore("rounds", 1, map[string]any{"level": 3}, nil) }},
		{"meta combo as a string", func() error { return a.SubmitScore("rounds", 1, map[string]any{"combo": "3"}, nil) }},
		{"meta string over 24 characters", func() error {
			return a.SubmitScore("rounds", 1, map[string]any{"mode": strings.Repeat("m", 25)}, nil)
		}},
		{"meta number not finite", func() error { return a.SubmitScore("rounds", 1, map[string]any{"accuracy": math.Inf(-1)}, nil) }},
		{"empty achievement", func() error { return a.UnlockAchievement("", nil) }},
		{"achievement with a space", func() error { return a.UnlockAchievement("first win", nil) }},
		{"achievement over 48 characters", func() error { return a.UnlockAchievement(long, nil) }},
	}
	for _, c := range cases {
		if err := c.call(); !errors.Is(err, ErrInvalidRequest) {
			t.Errorf("%s: err = %v, want ErrInvalidRequest", c.name, err)
		}
	}
	if len(h.asked) != 0 {
		t.Fatalf("%d invalid requests reached the host", len(h.asked))
	}
	// The SDK's own shapes pass: digits and a hyphen in an achievement id.
	if err := a.UnlockAchievement("3-in-a-row_x", nil); err != nil {
		t.Fatalf("a valid achievement id was refused: %v", err)
	}
}

func TestRequestsAreUnavailableOutsideOpenGame(t *testing.T) {
	// No host at all, a host that is not inside OpenGame, a host that carries
	// no requests, and a host that could not send.
	if err := New(nil).SubmitScore("rounds", 1, nil, nil); !errors.Is(err, ErrUnavailable) {
		t.Errorf("no host: %v", err)
	}
	outside := &askingHost{fakeHost: &fakeHost{activeOnOpen: "false"}}
	a := New(outside)
	a.Init()
	if err := a.SubmitScore("rounds", 1, nil, nil); !errors.Is(err, ErrUnavailable) {
		t.Errorf("outside OpenGame: %v", err)
	}
	plain := inFrame()
	b := New(plain)
	b.Init()
	if err := b.UnlockAchievement("first_win", nil); !errors.Is(err, ErrUnavailable) {
		t.Errorf("a host without requests: %v", err)
	}
	h, c := asking()
	h.refuse = true
	called := false
	if err := c.UnlockAchievement("first_win", func(Result) { called = true }); !errors.Is(err, ErrUnavailable) {
		t.Errorf("a host that could not send: %v", err)
	}
	if n := c.pendingCount(); n != 0 {
		t.Fatalf("%d requests are pending after a refused send, want 0", n)
	}
	// The refused request took id 1. An answer under that id finds no one.
	h.answer(1, `{"ok":true,"value":null}`)
	if called {
		t.Error("the callback of a request that was never sent ran")
	}
	h.refuse = false
	if err := c.UnlockAchievement("first_win", nil); err != nil {
		t.Fatalf("the next request: %v", err)
	}
}

// fakeTimers stands in for time.AfterFunc: nothing fires until the test says so.
type fakeTimers struct {
	timers []*fakeTimer
}

type fakeTimer struct {
	d       time.Duration
	f       func()
	stopped bool
	fired   bool
}

func (ft *fakeTimers) after(d time.Duration, f func()) func() bool {
	t := &fakeTimer{d: d, f: f}
	ft.timers = append(ft.timers, t)
	return func() bool {
		was := !t.stopped && !t.fired
		t.stopped = true
		return was
	}
}

func (ft *fakeTimers) fire(i int) {
	t := ft.timers[i]
	if t.stopped || t.fired {
		return
	}
	t.fired = true
	t.f()
}

func TestAnUnansweredRequestTimesOutOnItsOwn(t *testing.T) {
	h, a := asking()
	timers := &fakeTimers{}
	a.after = timers.after
	var got []Result
	if err := a.UnlockAchievement("first_win", func(r Result) { got = append(got, r) }); err != nil {
		t.Fatal(err)
	}
	if len(timers.timers) != 1 || timers.timers[0].d != requestTimeout {
		t.Fatalf("timers = %+v, want one of %v", timers.timers, requestTimeout)
	}
	if len(got) != 0 {
		t.Fatal("the callback ran before the platform had its time")
	}
	// No further request is needed: the timer alone tells the caller.
	timers.fire(0)
	if len(got) != 1 || got[0].OK || got[0].Error != "timeout" {
		t.Fatalf("after the timeout the callback got %+v, want one timeout", got)
	}
	if n := a.pendingCount(); n != 0 {
		t.Fatalf("%d requests are pending after the timeout, want 0", n)
	}
	// A late answer to a request that timed out is ignored.
	h.answer(h.asked[0].id, `{"ok":true,"value":null}`)
	if len(got) != 1 {
		t.Fatal("a late answer reached a callback that had already timed out")
	}
}

func TestAnAnswerStopsTheTimeout(t *testing.T) {
	h, a := asking()
	timers := &fakeTimers{}
	a.after = timers.after
	calls := 0
	if err := a.UnlockAchievement("first_win", func(Result) { calls++ }); err != nil {
		t.Fatal(err)
	}
	h.answer(h.asked[0].id, `{"ok":true,"value":null}`)
	if !timers.timers[0].stopped {
		t.Fatal("the answer left the timeout running")
	}
	// Even a timer that fires anyway (it raced the answer) finds nothing to do.
	timers.timers[0].stopped = false
	timers.fire(0)
	if calls != 1 {
		t.Fatalf("the callback ran %d times, want 1", calls)
	}
}

func TestARefusedSendStopsItsTimeout(t *testing.T) {
	h, a := asking()
	timers := &fakeTimers{}
	a.after = timers.after
	h.refuse = true
	if err := a.UnlockAchievement("first_win", nil); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("err = %v, want ErrUnavailable", err)
	}
	if len(timers.timers) != 1 || !timers.timers[0].stopped {
		t.Fatalf("timers = %+v, want one stopped timer", timers.timers)
	}
}

func TestUnansweredRequestsAreBounded(t *testing.T) {
	_, a := asking()
	timers := &fakeTimers{}
	a.after = timers.after
	for i := 0; i < maxPendingRequests; i++ {
		if err := a.UnlockAchievement("first_win", nil); err != nil {
			t.Fatalf("request %d: %v", i, err)
		}
	}
	if err := a.UnlockAchievement("first_win", nil); !errors.Is(err, ErrRateLimited) {
		t.Fatalf("request past the bound: err = %v, want ErrRateLimited", err)
	}
	// A request the bound turned away starts no timer and holds no place.
	if len(timers.timers) != maxPendingRequests {
		t.Fatalf("%d timers, want %d", len(timers.timers), maxPendingRequests)
	}
	// Once one request has timed out there is room again.
	timers.fire(0)
	if err := a.UnlockAchievement("first_win", nil); err != nil {
		t.Fatalf("request after one timed out: %v", err)
	}
}

func TestARealTimerDeliversTheTimeout(t *testing.T) {
	_, a := asking()
	// The real clock, with a short wait in place of the 30 seconds.
	a.after = func(_ time.Duration, f func()) func() bool {
		return time.AfterFunc(5*time.Millisecond, f).Stop
	}
	got := make(chan Result, 1)
	if err := a.UnlockAchievement("first_win", func(r Result) { got <- r }); err != nil {
		t.Fatal(err)
	}
	select {
	case r := <-got:
		if r.OK || r.Error != "timeout" {
			t.Fatalf("answer = %+v, want a timeout", r)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no timeout was delivered")
	}
}

func TestScoreMetaIsMeasuredAsTheSDKMeasuresIt(t *testing.T) {
	h, a := asking()
	// The SDK counts UTF-16 units: 13 of these are 26 units, over the 24 limit.
	if err := a.SubmitScore("rounds", 1, map[string]any{"label": strings.Repeat("\U0001F3AF", 13)}, nil); !errors.Is(err, ErrInvalidRequest) {
		t.Errorf("13 two-unit characters: err = %v, want ErrInvalidRequest", err)
	}
	// 12 of them are 24 units and pass.
	if err := a.SubmitScore("rounds", 1, map[string]any{"label": strings.Repeat("\U0001F3AF", 12)}, nil); err != nil {
		t.Errorf("12 two-unit characters: %v", err)
	}
	// Four full strings of '<' are about 150 bytes of JSON, well under 384.
	// They are not counted as six-byte \u003c escapes, and are sent as written.
	full := strings.Repeat("<", 24)
	before := len(h.asked)
	err := a.SubmitScore("rounds", 1, map[string]any{"label": full, "mode": full, "level": full, "character": full}, nil)
	if err != nil {
		t.Fatalf("four 24-character strings: %v", err)
	}
	if len(h.asked) != before+1 || !strings.Contains(h.asked[before].args, `"label":"`+full+`"`) {
		t.Fatalf("args = %+v", h.asked[before:])
	}
}

func TestAGarbledResultIsIgnored(t *testing.T) {
	h, a := asking()
	calls := 0
	if err := a.UnlockAchievement("first_win", func(Result) { calls++ }); err != nil {
		t.Fatal(err)
	}
	h.say("result", `not json`)
	h.say("result", `{"id":999,"result":{"ok":true}}`)
	h.say("result", `{"id":"1","result":{"ok":true}}`)
	if calls != 0 {
		t.Fatalf("a garbled or foreign result ran the callback %d times", calls)
	}
	h.answer(h.asked[0].id, `{"ok":true}`)
	if calls != 1 {
		t.Fatalf("the real answer ran the callback %d times, want 1", calls)
	}
}

func TestPackageRequestsAreUnavailableWithoutAHost(t *testing.T) {
	old := std
	std = New(nil)
	defer func() { std = old }()
	if err := SubmitScore("rounds", 1, nil, nil); !errors.Is(err, ErrUnavailable) {
		t.Errorf("SubmitScore: %v", err)
	}
	if err := UnlockAchievement("first_win", nil); !errors.Is(err, ErrUnavailable) {
		t.Errorf("UnlockAchievement: %v", err)
	}
}
