package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/action"
)

func TestISRExternalBypassHeaderIgnored(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "static", "notes"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "static", "notes", "index.html"), []byte("cached-static"), 0644); err != nil {
		t.Fatal(err)
	}
	writeISRManifest(t, root, isrManifest{Routes: []isrRoute{{Path: "/notes", File: "notes/index.html", RevalidateSeconds: 60}}})

	app := New()
	app.SetRuntimeRoot(root)
	app.EnableISR()
	var originCalls atomic.Int32
	app.Page("GET /notes", func(ctx *Context) gosx.Node {
		originCalls.Add(1)
		return gosx.Text("origin-dynamic")
	})
	handler := app.Build()

	// Seed valid ISR state so page is fresh.
	if !app.isr.load(root) {
		t.Fatal("failed to load isr manifest")
	}
	art, ok := app.isr.artifact("/notes")
	if !ok {
		t.Fatal("missing isr artifact")
	}
	app.isr.updateState(art, time.Now().UTC(), app.Revalidator())

	req := httptest.NewRequest(http.MethodGet, "/notes/", nil)
	req.Header.Set("Accept", "text/html")
	req.Header.Set("X-GoSX-ISR-Revalidate", "1")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)

	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "cached-static") {
		t.Fatalf("expected cached static HTML despite external bypass header, got code=%d body=%q", w.Code, w.Body.String())
	}
	if originCalls.Load() != 0 {
		t.Fatalf("external X-GoSX-ISR-Revalidate header triggered %d origin renders, want 0", originCalls.Load())
	}
}

func TestISRColdStartWaiterWakesAndHonorsCancel(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "static"), 0755); err != nil {
		t.Fatal(err)
	}
	writeISRManifest(t, root, isrManifest{Routes: []isrRoute{{Path: "/cold", File: "cold/index.html", RevalidateSeconds: 60}}})

	app := New()
	app.SetRuntimeRoot(root)
	app.EnableISR()
	started := make(chan struct{})
	release := make(chan struct{})
	var renders atomic.Int32
	app.Page("GET /cold", func(ctx *Context) gosx.Node {
		if renders.Add(1) == 1 {
			close(started)
			<-release
		}
		return gosx.Text("generated-cold-page")
	})
	handler := app.Build()

	var wg sync.WaitGroup
	wg.Add(1)
	winnerCode := 0
	go func() {
		defer wg.Done()
		req := httptest.NewRequest(http.MethodGet, "/cold/", nil)
		req.Header.Set("Accept", "text/html")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		winnerCode = w.Code
	}()

	<-started

	// Cancelled waiter returns promptly without waiting isrColdStartWait.
	cancelCtx, cancel := context.WithCancel(context.Background())
	reqCancel := httptest.NewRequest(http.MethodGet, "/cold/", nil).WithContext(cancelCtx)
	reqCancel.Header.Set("Accept", "text/html")
	art, ok := app.isr.artifact("/cold")
	if !ok {
		t.Fatal("missing cold artifact")
	}
	cancelStart := time.Now()
	cancel()
	if _, _, gotOK := app.awaitISRArtifact(reqCancel.Context(), art); gotOK {
		t.Fatal("cancelled awaitISRArtifact must return false")
	}
	if elapsed := time.Since(cancelStart); elapsed > 200*time.Millisecond {
		t.Fatalf("cancelled waiter took too long: %v", elapsed)
	}

	// Live waiter wakes up on waiter channel as soon as winner writes artifact.
	waiterDone := make(chan bool, 1)
	go func() {
		_, mode, gotOK := app.awaitISRArtifact(context.Background(), art)
		waiterDone <- gotOK && mode == "MISS"
	}()

	time.Sleep(15 * time.Millisecond)
	close(release)
	wg.Wait()
	if winnerCode != http.StatusOK {
		t.Fatalf("winner status = %d", winnerCode)
	}
	select {
	case wokeOK := <-waiterDone:
		if !wokeOK {
			t.Fatal("expected cold-start waiter to wake and return MISS=true")
		}
	case <-time.After(time.Second):
		t.Fatal("cold-start waiter timed out waiting for completion notification")
	}
}

func TestISRActionCommitAutomaticallyInvalidatesRouteTags(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "static", "posts"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "static", "posts", "index.html"), []byte("stale-v1"), 0644); err != nil {
		t.Fatal(err)
	}
	writeISRManifest(t, root, isrManifest{
		Routes: []isrRoute{{
			Path:              "/posts",
			File:              "posts/index.html",
			RevalidateSeconds: 3600,
			Tags:              []string{"posts", "feed"},
		}},
	})

	app := New()
	app.SetRuntimeRoot(root)
	app.EnableISR()

	var version atomic.Int32
	version.Store(1)
	app.Page("GET /posts", func(ctx *Context) gosx.Node {
		if version.Load() >= 2 {
			return gosx.Text("fresh-v2")
		}
		return gosx.Text("stale-v1")
	})

	type postInput struct {
		Title string `json:"title"`
	}
	type postOutput struct {
		Saved bool `json:"saved"`
	}
	savePost := action.NewTyped[postInput, postOutput](
		"save-post",
		func(ctx *action.Context, in postInput) (postOutput, error) {
			version.Store(2)
			return postOutput{Saved: true}, nil
		},
		action.WithTypedTags[postInput, postOutput]("posts"),
	)
	MountTypedAction(app, "/gosx/action/save-post", savePost)

	handler := app.Build()

	// Seed fresh ISR state so /posts/ is a HIT initially.
	if !app.isr.load(root) {
		t.Fatal("failed to load isr manifest")
	}
	art, ok := app.isr.artifact("/posts")
	if !ok {
		t.Fatal("missing /posts isr artifact")
	}
	app.isr.updateState(art, time.Now().UTC(), app.Revalidator())

	req1 := httptest.NewRequest(http.MethodGet, "/posts/", nil)
	req1.Header.Set("Accept", "text/html")
	w1 := httptest.NewRecorder()
	handler.ServeHTTP(w1, req1)
	if w1.Code != http.StatusOK || w1.Header().Get("X-GoSX-ISR") != "HIT" {
		t.Fatalf("expected initial HIT, got code=%d isr=%q body=%q", w1.Code, w1.Header().Get("X-GoSX-ISR"), w1.Body.String())
	}

	// Commit typed action carrying tag "posts".
	actReq := httptest.NewRequest(http.MethodPost, "/gosx/action/save-post", strings.NewReader(`{"title":"hello"}`))
	actReq.Header.Set("Content-Type", "application/json")
	actReq.Header.Set("Accept", "application/json")
	wAct := httptest.NewRecorder()
	handler.ServeHTTP(wAct, actReq)
	if wAct.Code != http.StatusOK {
		t.Fatalf("action commit failed: code=%d body=%s", wAct.Code, wAct.Body.String())
	}
	if wAct.Header().Get(action.InvalidateTagsHeader) != "posts" {
		t.Fatalf("expected %s=posts, got %q", action.InvalidateTagsHeader, wAct.Header().Get(action.InvalidateTagsHeader))
	}

	// Next request to /posts/ must observe STALE (serving cached snapshot while refreshing) and eventually serve fresh-v2.
	req2 := httptest.NewRequest(http.MethodGet, "/posts/", nil)
	req2.Header.Set("Accept", "text/html")
	w2 := httptest.NewRecorder()
	handler.ServeHTTP(w2, req2)
	if w2.Code != http.StatusOK || w2.Header().Get("X-GoSX-ISR") != "STALE" {
		t.Fatalf("expected STALE after action commit, got code=%d isr=%q", w2.Code, w2.Header().Get("X-GoSX-ISR"))
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		req3 := httptest.NewRequest(http.MethodGet, "/posts/", nil)
		req3.Header.Set("Accept", "text/html")
		w3 := httptest.NewRecorder()
		handler.ServeHTTP(w3, req3)
		if strings.Contains(w3.Body.String(), "fresh-v2") {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("ISR background refresh did not publish fresh-v2 after action tag invalidation")
}
