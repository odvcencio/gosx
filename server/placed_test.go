package server_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/server"
)

func placedProgram(name string) *program.Program {
	return &program.Program{Name: name, Nodes: []program.Node{{Kind: program.NodeElement, Tag: "p"}}}
}

// The handler drops what it built, as a component that guards its children does.
func TestAppSendsOnlyWhatItsDocumentHolds(t *testing.T) {
	app := server.New()
	app.Page("GET /", func(ctx *server.Context) gosx.Node {
		ctx.Runtime().SetProgramDir("/islands")
		_ = ctx.Runtime().Island(placedProgram("Secret"), map[string]any{"phone": "SECRET"})
		_ = ctx.Engine(engine.Config{Name: "Chart", Kind: engine.KindSurface, Props: []byte(`{"v":"SECRET"}`)}, gosx.Text(""))
		_ = ctx.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) {
			t.Error("a section that is not sent ran")
			return gosx.Text("SECRET"), nil
		})
		// A headless engine registered in Go has no element to look for.
		_ = ctx.Engine(engine.Config{Name: "Sync", Kind: engine.KindWorker}, gosx.Text(""))
		return gosx.El("main", ctx.Runtime().Island(placedProgram("Public"), map[string]any{"phone": "public"}))
	})
	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
	got := w.Body.String()
	for _, never := range []string{"SECRET", "Secret", "Chart", `"islands":2`} {
		if strings.Contains(got, never) {
			t.Errorf("sent %q:\n%s", never, got)
		}
	}
	for _, want := range []string{`"phone":"public"`, `"component":"Sync"`, `"islands":1`, `"engines":1`, "/islands/Public"} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q:\n%s", want, got)
		}
	}
}

// StreamShell flushes its head before the body exists.
func TestStreamShellSendsOnlyWhatItSends(t *testing.T) {
	for _, structured := range []bool{false, true} {
		state := server.NewPageState()
		_ = state.Runtime().Island(placedProgram("Secret"), map[string]any{"phone": "SECRET"})
		later := state.Runtime().Island(placedProgram("Later"), map[string]any{"phone": "later"})
		_ = state.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) {
			// Beside a BodyFunc the sections start before the body is known.
			if !structured {
				t.Error("a section that is not sent ran")
			}
			return gosx.Text("SECRET"), nil
		})
		shown := state.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) { return gosx.Text("SHOWN"), nil })
		res := server.HTMLResponse{StreamShell: true, Deferred: state.DeferredRegistry()}
		if structured {
			res.Head = state.Head()
			res.BodyFunc = func() gosx.Node {
				return gosx.Fragment(later, shown, state.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) { return gosx.Text("FROM-BODY"), nil }))
			}
		} else {
			res.Node = gosx.Fragment(state.Head(), later, shown)
		}
		w := httptest.NewRecorder()
		server.WriteHTML(w, res)
		got := w.Body.String()
		for _, never := range []string{"SECRET", "Secret"} {
			if strings.Contains(got, never) {
				t.Errorf("structured=%v sent %q:\n%s", structured, never, got)
			}
		}
		want := []string{`"phone":"later"`, "SHOWN"}
		if structured {
			want = append(want, "FROM-BODY")
		}
		for _, part := range want {
			if !strings.Contains(got, part) {
				t.Errorf("structured=%v missing %q:\n%s", structured, part, got)
			}
		}
	}
}

// The first bytes go out before the slow body, and nothing keeps the page from
// getting its manifest and its sections.
func TestStreamShellDoesNotWaitForItsManifest(t *testing.T) {
	for _, kind := range []string{"island", "engine"} {
		for _, place := range []string{"shell", "body"} {
			t.Run(kind+"/section in "+place, func(t *testing.T) {
				state := server.NewPageState()
				var node gosx.Node
				if kind == "island" {
					node = state.Runtime().Island(placedProgram("Cart"), map[string]any{"n": "public"})
				} else {
					node = state.Engine(engine.Config{Name: "Chart", Kind: engine.KindSurface, MountID: "chart", Props: []byte(`{"n":"public"}`)}, gosx.Text(""))
				}
				section := state.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) { return gosx.Text("DONE"), nil })
				shell, body := gosx.El("header", gosx.Text("SITE")), gosx.El("main", node)
				if place == "shell" {
					shell = gosx.Fragment(shell, section)
				} else {
					body = gosx.Fragment(body, section)
				}
				w := httptest.NewRecorder()
				server.WriteHTML(w, server.HTMLResponse{
					StreamShell: true, Deferred: state.DeferredRegistry(), Head: state.Head(), Shell: shell,
					BodyFunc: func() gosx.Node {
						if early := w.Body.String(); !strings.Contains(early, "SITE") || strings.Contains(early, `"public"`) {
							t.Errorf("before the body: %s", early)
						}
						return body
					},
				})
				got := w.Body.String()
				for _, want := range []string{"DONE", `"n":"public"`} {
					if strings.Count(got, want) != 1 {
						t.Errorf("want one %q in:\n%s", want, got)
					}
				}
				if at := strings.Index(got, `<script id="gosx-manifest"`); at < 0 || at > strings.Index(got, "</body>") {
					t.Errorf("manifest at %d in:\n%s", at, got)
				}
			})
		}
	}
}

// A section inside a section starts when the outer one is on the page, without
// waiting for the slow ones beside it.
func TestNestedSectionDoesNotWaitForOthers(t *testing.T) {
	state := server.NewPageState()
	innerRan := make(chan struct{})
	inner := state.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) {
		close(innerRan)
		return gosx.Text("INNER"), nil
	})
	outer := state.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) { return gosx.El("p", gosx.Text("OUTER"), inner), nil })
	slow := state.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) {
		select {
		case <-innerRan:
		case <-time.After(10 * time.Second):
			t.Error("the inner section waited for the slow one")
		}
		return gosx.Text("SLOW"), nil
	})
	w := httptest.NewRecorder()
	server.WriteHTML(w, server.HTMLResponse{Node: gosx.Fragment(outer, slow), Deferred: state.DeferredRegistry()})
	got := w.Body.String()
	at := -1
	for _, want := range []string{"OUTER", "INNER"} {
		next := strings.Index(got, want)
		if next <= at {
			t.Fatalf("%q at %d after %d:\n%s", want, next, at, got)
		}
		at = next
	}
	if !strings.Contains(got, "SLOW") {
		t.Fatal(got)
	}
}

// Run with the race detector: a section that runs already registers engines
// while the page is still being written.
func TestSectionsRegisterWhileThePageIsWritten(t *testing.T) {
	state := server.NewPageState()
	shown := state.Runtime().Island(placedProgram("Shown"), map[string]any{"n": "public"})
	done := make(chan struct{})
	section := state.Defer(gosx.Text("LOADING"), func() (gosx.Node, error) {
		defer close(done)
		for range 50 {
			_ = state.Engine(engine.Config{Name: "Chart", Kind: engine.KindSurface}, gosx.Text(""))
		}
		return gosx.Text("DONE"), nil
	})
	w := httptest.NewRecorder()
	server.WriteHTML(w, server.HTMLResponse{
		StreamShell: true, Deferred: state.DeferredRegistry(), Head: state.Head(), Shell: gosx.Fragment(shown, section),
		BodyFunc: func() gosx.Node { return gosx.El("main") },
	})
	<-done
	if got := w.Body.String(); !strings.Contains(got, "DONE") || !strings.Contains(got, `"n":"public"`) {
		t.Fatal(got)
	}
}

// Sections start before the body of a streamed page, so both register at once.
// Each must keep what it registered, also when a section asks for the page
// runtime first.
func TestSectionsAndBodyKeepWhatTheyRegister(t *testing.T) {
	const each = 400
	state := server.NewPageState()
	register := func() {
		for range each {
			_ = state.Engine(engine.Config{Name: "Chart", Kind: engine.KindSurface}, gosx.Text(""))
			state.Runtime().ManagedScript("/chart.js", server.ManagedScriptOptions{})
			_ = state.Defer(gosx.Text(""), func() (gosx.Node, error) { return gosx.Text(""), nil })
		}
	}
	var together, done sync.WaitGroup
	section := func() (gosx.Node, error) {
		defer done.Done()
		together.Done()
		together.Wait()
		register()
		return gosx.Text("DONE"), nil
	}
	together.Add(3)
	done.Add(2)
	first, second := state.Defer(gosx.Text(""), section), state.Defer(gosx.Text(""), section)
	server.WriteHTML(httptest.NewRecorder(), server.HTMLResponse{
		StreamShell: true, Deferred: state.DeferredRegistry(), Shell: gosx.Fragment(first, second),
		BodyFunc: func() gosx.Node {
			together.Done()
			together.Wait()
			register()
			head := state.Head() // beside the sections, as a layout does
			done.Wait()
			return head
		},
	})
	if got := state.Runtime().Summary().Engines; got != 3*each {
		t.Fatalf("the page lists %d engines, want %d", got, 3*each)
	}
}

// Go code may register an engine and write the element for it by hand. Text of
// a visitor that looks like such an element does not count.
func TestEngineStaysWithItsHandWrittenElement(t *testing.T) {
	for _, c := range []struct {
		name string
		body gosx.Node
		sent bool
	}{
		{"double quotes", gosx.RawHTML(`<canvas class="wide" id="chart"></canvas>`), true},
		{"single quotes", gosx.RawHTML(`<canvas class='wide' id='chart'></canvas>`), true},
		{"node", gosx.El("canvas", gosx.Attrs(gosx.Attr("id", "chart"))), true},
		{"no element", gosx.El("p", gosx.Text("none")), false},
		{"longer ID", gosx.RawHTML(`<canvas id="chart-2"></canvas><canvas id='chart2'></canvas>`), false},
		{"text", gosx.El("p", gosx.Attrs(gosx.Attr("title", ` id='chart' id="chart" `)), gosx.Text(` id='chart' id="chart" `)), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			state := server.NewPageState()
			_ = state.Engine(engine.Config{Name: "Chart", Kind: engine.KindSurface, MountID: "chart", Props: []byte(`{"n":"PROPS"}`)}, gosx.Text(""))
			w := httptest.NewRecorder()
			server.WriteHTML(w, server.HTMLResponse{Node: gosx.Fragment(c.body, state.Head()), Deferred: state.DeferredRegistry()})
			if got := strings.Contains(w.Body.String(), "PROPS"); got != c.sent {
				t.Fatalf("entry sent: %v, want %v:\n%s", got, c.sent, w.Body)
			}
		})
	}
}
