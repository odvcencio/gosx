//go:build js && wasm

package opengame

import (
	"sync"
	"syscall/js"
	"testing"
	"time"
)

type fakeAPI struct {
	mu      sync.Mutex
	onEvent js.Value
	opens   int
	readies int
	fulls   int
	tracks  []string
	funcs   []js.Func
}

func (f *fakeAPI) install(t *testing.T, active bool) {
	g := js.Global()
	hadHost := !g.Get("__gosx").IsUndefined()
	if !hadHost {
		g.Set("__gosx", g.Get("Object").New())
	}
	host := g.Get("__gosx")
	prev := host.Get("opengame")
	t.Cleanup(func() {
		host.Set("opengame", prev)
		if !hadHost {
			g.Set("__gosx", js.Undefined())
		}
		for _, fn := range f.funcs {
			fn.Release()
		}
	})
	fn := func(h func(args []js.Value) any) js.Func {
		x := js.FuncOf(func(_ js.Value, args []js.Value) any { return h(args) })
		f.funcs = append(f.funcs, x)
		return x
	}
	api := g.Get("Object").New()
	api.Set("open", fn(func(a []js.Value) any {
		f.mu.Lock()
		f.opens++
		f.onEvent = a[0].Get("onEvent")
		f.mu.Unlock()
		// The browser chunk reports inside open.
		f.onEvent.Invoke("mute", "true")
		return active
	}))
	api.Set("ready", fn(func([]js.Value) any { f.mu.Lock(); f.readies++; f.mu.Unlock(); return nil }))
	api.Set("fullscreen", fn(func([]js.Value) any { f.mu.Lock(); f.fulls++; f.mu.Unlock(); return true }))
	api.Set("track", fn(func(a []js.Value) any {
		f.mu.Lock()
		f.tracks = append(f.tracks, a[0].String()+" "+a[1].String())
		f.mu.Unlock()
		return true
	}))
	host.Set("opengame", api)
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; i < 200; i++ {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func TestJSHostCarriesCallsBothWays(t *testing.T) {
	f := &fakeAPI{}
	f.install(t, true)
	a := New(platformHost())
	a.Init()
	waitFor(t, "active", a.Active)
	if !a.HostMuted() {
		t.Fatal("event sent inside open did not reach Go")
	}
	f.onEvent.Invoke("pause", "true")
	waitFor(t, "pause", a.Paused)
	a.Ready()
	a.Ready()
	if !a.RequestFullscreen() {
		t.Fatal("fullscreen not sent")
	}
	if err := a.Track("level_start", map[string]any{"level": 2}); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.opens != 1 || f.readies != 1 || f.fulls != 1 || len(f.tracks) != 1 || f.tracks[0] != `level_start {"level":2}` {
		t.Fatalf("opens %d readies %d fulls %d tracks %v", f.opens, f.readies, f.fulls, f.tracks)
	}
}

func TestJSHostInactivePage(t *testing.T) {
	f := &fakeAPI{}
	f.install(t, false)
	a := New(platformHost())
	a.Init()
	waitFor(t, "open", func() bool { f.mu.Lock(); defer f.mu.Unlock(); return f.opens == 1 })
	time.Sleep(20 * time.Millisecond)
	a.Ready()
	if a.Active() || a.RequestFullscreen() {
		t.Fatal("inactive page reported active")
	}
	if f.readies != 0 || f.fulls != 0 {
		t.Fatal("inactive page reached the browser")
	}
}

func TestJSHostWithoutTheChunkGivesUp(t *testing.T) {
	oldWait, oldStep := attachWait, attachStep
	attachWait, attachStep = 50*time.Millisecond, 10*time.Millisecond
	t.Cleanup(func() { attachWait, attachStep = oldWait, oldStep })
	a := New(platformHost())
	done := make(chan struct{})
	go func() { a.Init(); a.Ready(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Init waited on the chunk")
	}
	time.Sleep(100 * time.Millisecond)
	if a.Active() || a.HostMuted() || a.Paused() {
		t.Fatal("a page without the chunk is held")
	}
}

func TestJSHostChunkArrivesLate(t *testing.T) {
	a := New(platformHost())
	a.Init()
	f := &fakeAPI{}
	time.Sleep(30 * time.Millisecond)
	f.install(t, true)
	waitFor(t, "late attach", a.Active)
}
