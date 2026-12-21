package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx"
)

func TestAppSuspenseStreamsComponentBoundariesByCompletion(t *testing.T) {
	app := New()
	app.Page("GET /", func(ctx *Context) gosx.Node {
		return gosx.El("main",
			ctx.Suspense(
				gosx.El("p", gosx.Text("slow pending")),
				func() (gosx.Node, error) {
					time.Sleep(25 * time.Millisecond)
					return gosx.El("section", gosx.Text("SLOW-DONE")), nil
				},
			),
			ctx.Suspense(
				gosx.El("p", gosx.Text("fast pending")),
				func() (gosx.Node, error) {
					return gosx.El("section", gosx.Text("FAST-DONE")), nil
				},
			),
		)
	})

	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))

	body := w.Body.String()
	if !strings.Contains(body, `data-gosx-stream-boundary="component"`) {
		t.Fatalf("expected component stream boundary marker, got %q", body)
	}
	if !strings.Contains(body, `data-gosx-stream-template data-gosx-stream-target=`) {
		t.Fatalf("expected declarative stream target marker, got %q", body)
	}
	fast := strings.Index(body, "FAST-DONE")
	slow := strings.Index(body, "SLOW-DONE")
	if fast == -1 || slow == -1 {
		t.Fatalf("expected both streamed fragments, got %q", body)
	}
	if fast > slow {
		t.Fatalf("expected faster component boundary to stream first, got %q", body)
	}
}

func TestRenderDeferredChunkUsesCoreLifecycleWithNativeFallback(t *testing.T) {
	body := renderDeferredChunk("slot-1", `<section>resolved</section>`, "")
	if !strings.Contains(body, `window.__gosx&&window.__gosx.dom&&typeof window.__gosx.dom.replaceFragment==="function"`) {
		t.Fatalf("expected streamed chunk to prefer the core fragment lifecycle, got %q", body)
	}
	if !strings.Contains(body, `if(!replaced){slot.replaceWith(content);}`) {
		t.Fatalf("expected streamed chunk to retain native replacement fallback, got %q", body)
	}
	if !strings.Contains(body, `tpl.remove()`) {
		t.Fatalf("expected streamed chunk to remove its declarative template, got %q", body)
	}
}

func TestStreamShellFlushesHeadAndShellBeforeDeferredAndBodyFunc(t *testing.T) {
	const slowDelay = 250 * time.Millisecond
	const bodyDelay = 120 * time.Millisecond

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		deferred := NewDeferredRegistry()
		shell := gosx.El("header",
			gosx.Text("early-shell-marker"),
			deferred.Suspense(
				gosx.El("span", gosx.Text("slow-pending")),
				func() (gosx.Node, error) {
					time.Sleep(slowDelay)
					return gosx.El("span", gosx.Text("SLOW-CHUNK")), nil
				},
			),
		)
		StreamShell(w, HTMLResponse{
			Request:  r,
			Deferred: deferred,
			Head:     gosx.El("title", gosx.Text("early-head-marker")),
			Shell:    shell,
			BodyFunc: func() gosx.Node {
				time.Sleep(bodyDelay)
				return gosx.El("main",
					gosx.Text("late-body-marker"),
					deferred.Defer(
						gosx.El("span", gosx.Text("fast-pending")),
						func() (gosx.Node, error) {
							return gosx.El("span", gosx.Text("FAST-CHUNK")), nil
						},
					),
				)
			},
		})
	}))
	defer srv.Close()

	started := time.Now()
	res, err := http.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()

	shellAt, err := readUntilMarker(res.Body, "early-shell-marker")
	if err != nil {
		t.Fatalf("readUntilMarker failed: %v", err)
	}
	shellElapsed := shellAt.Sub(started)
	if shellElapsed >= bodyDelay {
		t.Fatalf("expected head+shell flush before BodyFunc (%v), got %v", bodyDelay, shellElapsed)
	}

	restBytes, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	rest := string(restBytes)
	if !strings.Contains(rest, "late-body-marker") {
		t.Fatalf("expected late-body-marker in streamed output, got %q", rest)
	}
	fastIdx := strings.Index(rest, "FAST-CHUNK")
	slowIdx := strings.Index(rest, "SLOW-CHUNK")
	if fastIdx == -1 || slowIdx == -1 {
		t.Fatalf("expected both FAST-CHUNK and SLOW-CHUNK, got %q", rest)
	}
	if fastIdx > slowIdx {
		t.Fatalf("expected out-of-order FAST-CHUNK before SLOW-CHUNK, got %q", rest)
	}
}

func TestWriteHTMLPreservesBufferedETagAnd304AndStreamShellOption(t *testing.T) {
	// 1. Standard buffered WriteHTML preserves ETag & 304 Not Modified.
	cache1 := NewCacheState()
	cache1.SetPolicy(PublicCache(60 * time.Second))
	req1 := httptest.NewRequest(http.MethodGet, "/buffered", nil)
	w1 := httptest.NewRecorder()
	WriteHTML(w1, HTMLResponse{
		Request: req1,
		Headers: make(http.Header),
		Cache:   cache1,
		Node:    gosx.El("main", gosx.Text("buffered-body")),
	})
	if w1.Code != http.StatusOK {
		t.Fatalf("first WriteHTML status = %d, want 200", w1.Code)
	}
	etag := w1.Header().Get("ETag")
	if etag == "" {
		t.Fatal("expected ETag on buffered WriteHTML")
	}

	cache2 := NewCacheState()
	cache2.SetPolicy(PublicCache(60 * time.Second))
	req2 := httptest.NewRequest(http.MethodGet, "/buffered", nil)
	req2.Header.Set("If-None-Match", etag)
	w2 := httptest.NewRecorder()
	WriteHTML(w2, HTMLResponse{
		Request: req2,
		Headers: make(http.Header),
		Cache:   cache2,
		Node:    gosx.El("main", gosx.Text("buffered-body")),
	})
	if w2.Code != http.StatusNotModified {
		t.Fatalf("conditional WriteHTML status = %d, want 304", w2.Code)
	}

	// 2. WriteHTML with StreamShell: true skips buffered ETag/304 and streams.
	deferred := NewDeferredRegistry()
	doc := HTMLDocument(&DocumentContext{
		Title: "Stream Opt",
		Body: gosx.El("main",
			gosx.Text("shell-ok"),
			deferred.Suspense(gosx.Text("wait"), func() (gosx.Node, error) {
				return gosx.Text("resolved-ok"), nil
			}),
		),
	})
	cache3 := NewCacheState()
	cache3.SetPolicy(PublicCache(60 * time.Second))
	req3 := httptest.NewRequest(http.MethodGet, "/stream-opt", nil)
	req3.Header.Set("If-None-Match", etag)
	w3 := httptest.NewRecorder()
	WriteHTML(w3, HTMLResponse{
		Request:     req3,
		Headers:     make(http.Header),
		Cache:       cache3,
		Deferred:    deferred,
		Node:        doc,
		StreamShell: true,
	})
	if w3.Code != http.StatusOK {
		t.Fatalf("StreamShell WriteHTML status = %d, want 200", w3.Code)
	}
	if w3.Header().Get("ETag") != "" {
		t.Fatalf("expected no buffered ETag in StreamShell mode, got %q", w3.Header().Get("ETag"))
	}
	if !strings.Contains(w3.Body.String(), "shell-ok") || !strings.Contains(w3.Body.String(), "resolved-ok") {
		t.Fatalf("unexpected StreamShell body: %q", w3.Body.String())
	}
}

func TestStreamShellSharedCacheStripsNonce(t *testing.T) {
	deferred := NewDeferredRegistry()
	cache := NewCacheState()
	cache.SetPolicy(PublicCache(30 * time.Second))
	req := httptest.NewRequest(http.MethodGet, "/shared-stream", nil)
	w := httptest.NewRecorder()

	StreamShell(w, HTMLResponse{
		Request:  req,
		Cache:    cache,
		Deferred: deferred,
		Nonce:    "secret-nonce-123",
		Head:     gosx.El("script", gosx.Attrs(gosx.Attr("nonce", "secret-nonce-123")), gosx.Text("window.__ok=1;")),
		Shell: gosx.El("div",
			deferred.Defer(gosx.Text("loading"), func() (gosx.Node, error) {
				return gosx.El("p", gosx.Text("chunk-ok")), nil
			}),
		),
	})

	body := w.Body.String()
	if strings.Contains(body, "secret-nonce-123") {
		t.Fatalf("expected shared-cache StreamShell to strip nonce, got %q", body)
	}
	if !strings.Contains(body, "chunk-ok") {
		t.Fatalf("expected deferred chunk in output, got %q", body)
	}
}

func TestRenderDeferredChunkEscapesCallerSuppliedID(t *testing.T) {
	slotID := "part&amp;two"
	chunk := renderDeferredChunk(slotID, "<p>resolved</p>", "")
	for _, want := range []string{
		`id="part&amp;amp;two-content"`,
		`data-gosx-stream-target="part&amp;amp;two"`,
		`"part\u0026amp;two"`,
		`"part\u0026amp;two-content"`,
	} {
		if !strings.Contains(chunk, want) {
			t.Fatalf("chunk missing %q in %q", want, chunk)
		}
	}
	registry := NewDeferredRegistry()
	placeholder := gosx.RenderHTML(registry.DeferWithOptions(DeferredOptions{ID: slotID}, gosx.Text("fallback"), func() (gosx.Node, error) {
		return gosx.Text("resolved"), nil
	}))
	if !strings.Contains(placeholder, `id="part&amp;amp;two"`) {
		t.Fatalf("placeholder missing escaped id in %q", placeholder)
	}
}

func TestStreamCancellationStopsDeferredWrites(t *testing.T) {
	for _, mode := range []string{"buffered", "shell", "shell-and-body"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			reg := NewDeferredRegistry()
			started := make(chan struct{})
			release := make(chan struct{})
			defer close(release)
			shell := reg.Suspense(gosx.Text("pending"), func() (gosx.Node, error) {
				close(started)
				<-release
				return gosx.Text("late"), nil
			})
			res := HTMLResponse{
				Request:  httptest.NewRequestWithContext(ctx, http.MethodGet, "/", nil),
				Deferred: reg, Node: shell, StreamShell: mode != "buffered",
			}
			if mode == "shell-and-body" {
				res.Shell = shell
				res.BodyFunc = func() gosx.Node {
					return reg.Suspense(gosx.Text("body"), func() (gosx.Node, error) {
						<-release
						return gosx.Text("late body"), nil
					})
				}
			}
			w := httptest.NewRecorder()
			done := make(chan struct{})
			go func() {
				defer close(done)
				WriteHTML(w, res)
			}()
			select {
			case <-started:
			case <-time.After(3 * time.Second):
				t.Fatal("deferred resolver did not start")
			}
			cancel()
			select {
			case <-done:
			case <-time.After(3 * time.Second):
				t.Fatal("request still waiting on a canceled resolver")
			}
			if !w.Flushed || strings.Contains(w.Body.String(), "late") || strings.Contains(w.Body.String(), "</html>") {
				t.Fatalf("expected only the flushed prefix, got %q", w.Body.String())
			}
		})
	}
}

func TestStripResponseNonceAttributeAvoidsAbsentAndPreservesEscapedNonces(t *testing.T) {
	unchanged := "<main>unchanged</main>"
	got := stripResponseNonceAttribute(unchanged, "missing")
	if got != unchanged {
		t.Fatal("absent nonce should return the original markup")
	}

	nonce := `n&"once`
	nonceAttr := gosx.RenderAttrs(gosx.Attrs(gosx.Attr("nonce", nonce)))
	got = stripResponseNonceAttribute("<script"+nonceAttr+">x</script>", nonce)
	if got != "<script>x</script>" {
		t.Fatalf("escaped nonce attribute was not stripped: %q", got)
	}
}
