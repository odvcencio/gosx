package server

import (
	"context"
	"errors"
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

	refreshed := make(chan OperationEvent, 1)
	app.UseOperationObserver(OperationObserverFunc(func(event OperationEvent) {
		if event.Component == "isr" && event.Operation == "refresh" {
			refreshed <- event
		}
	}))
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

	// HTML can be visible before the new tag versions are stored. Polling
	// in that window can start a second refresh during test cleanup.
	select {
	case event := <-refreshed:
		if event.Status != "ok" || event.Target != art.page.Path {
			t.Fatalf("unexpected ISR refresh: %+v", event)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("ISR background refresh did not complete after action tag invalidation")
	}

	req3 := httptest.NewRequest(http.MethodGet, "/posts/", nil)
	req3.Header.Set("Accept", "text/html")
	w3 := httptest.NewRecorder()
	handler.ServeHTTP(w3, req3)
	if w3.Code != http.StatusOK || w3.Header().Get("X-GoSX-ISR") != "HIT" || !strings.Contains(w3.Body.String(), "fresh-v2") {
		t.Fatalf("expected fresh-v2 cache HIT, got code=%d isr=%q body=%q", w3.Code, w3.Header().Get("X-GoSX-ISR"), w3.Body.String())
	}
}

type failingSaveStateStore struct {
	ISRStore
	err error
}

func (s failingSaveStateStore) SaveState(_, _ string, _ ISRPageState) error { return s.err }

func TestISRRegenerateSnapshotsVersionsBeforeRender(t *testing.T) {
	root := t.TempDir()
	store := NewInMemoryISRStore()
	cfg := &isrConfig{}
	artifact := isrArtifact{staticDir: root, bundleRoot: root, store: store, page: isrRoute{Path: "/posts", File: "posts/index.html", Tags: []string{"posts"}}}
	revalidator := NewRevalidator()
	started := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := cfg.regenerate(artifact, nil, revalidator, func(w http.ResponseWriter, _ *http.Request, _ bool) {
			close(started)
			<-release
			_, _ = w.Write([]byte("rendered-body"))
		})
		done <- err
	}()
	<-started
	revalidator.RevalidateTag("posts")
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !cfg.stale(artifact, revalidator) {
		t.Fatal("invalidation during render was recorded as current; stale = false, want true")
	}
}

func TestISRRegenerateReportsSaveStateFailure(t *testing.T) {
	root := t.TempDir()
	sentinel := errors.New("save state boom")
	store := failingSaveStateStore{ISRStore: NewInMemoryISRStore(), err: sentinel}
	cfg := &isrConfig{}
	artifact := isrArtifact{staticDir: root, bundleRoot: root, store: store, page: isrRoute{Path: "/posts", File: "posts/index.html", Tags: []string{"posts"}}}
	_, err := cfg.regenerate(artifact, nil, NewRevalidator(), func(w http.ResponseWriter, _ *http.Request, _ bool) {
		_, _ = w.Write([]byte("rendered-body"))
	})
	if !errors.Is(err, sentinel) {
		t.Fatalf("regenerate error = %v, want %v", err, sentinel)
	}
}

func TestISRLocaleMiddlewareBypassesPathOnlyArtifact(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "static", "about"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "static", "about", "index.html"), []byte("english-artifact"), 0644); err != nil {
		t.Fatal(err)
	}
	writeISRManifest(t, root, isrManifest{Routes: []isrRoute{{Path: "/about", File: "about/index.html"}}})
	app := New()
	app.SetRuntimeRoot(root)
	app.EnableISR()
	app.UseI18n(I18nConfig{Locales: []string{"en", "fr"}, DefaultLocale: "en"})
	app.Page("GET /about", func(ctx *Context) gosx.Node { return gosx.Text(RequestLocale(ctx.Request) + " origin") })
	handler := app.Build()

	for _, target := range []string{"/fr/about", "/fr/about/"} {
		req := httptest.NewRequest(http.MethodGet, target, nil)
		req.Header.Set("Accept", "text/html")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if loc := w.Header().Get("Location"); loc != "" && !strings.HasPrefix(loc, "/fr/") {
			t.Fatalf("GET %s redirect %q lost the locale prefix", target, loc)
		}
		if w.Code == http.StatusOK && strings.Contains(w.Body.String(), "english-artifact") {
			t.Fatalf("GET %s served the default-language artifact: %q", target, w.Body.String())
		}
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200 with French origin content (body %q)", target, w.Code, w.Body.String())
		}
		if !strings.Contains(w.Body.String(), "fr origin") {
			t.Fatalf("GET %s did not serve French origin content: %q", target, w.Body.String())
		}
	}
}

func TestISRReadArtifactPairsBodyWithItsOwnModTime(t *testing.T) {
	root := t.TempDir()
	staticDir := filepath.Join(root, "static")
	if err := os.MkdirAll(staticDir, 0755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(staticDir, "index.html")
	bodyA := []byte("fixture-a-body")
	bodyB := []byte("fixture-b-body")
	timeA := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	timeB := time.Date(2026, 2, 2, 0, 0, 0, 0, time.UTC)
	write := func(body []byte, mod time.Time) {
		tmp := target + ".tmp"
		if err := os.WriteFile(tmp, body, 0644); err != nil {
			t.Error(err)
			return
		}
		if err := os.Chtimes(tmp, mod, mod); err != nil {
			t.Error(err)
			return
		}
		if err := os.Rename(tmp, target); err != nil {
			t.Error(err)
		}
	}
	write(bodyA, timeA)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 3000; i++ {
			if i%2 == 0 {
				write(bodyA, timeA)
			} else {
				write(bodyB, timeB)
			}
		}
	}()
	store := NewInMemoryISRStore()
	for i := 0; i < 3000; i++ {
		art, err := store.ReadArtifact(staticDir, "/", "index.html")
		if err != nil {
			continue
		}
		okA := string(art.Body) == string(bodyA) && art.ModTime.Equal(timeA)
		okB := string(art.Body) == string(bodyB) && art.ModTime.Equal(timeB)
		if !okA && !okB {
			t.Fatalf("paired %q with modTime %v", art.Body, art.ModTime)
		}
	}
	<-done
}

type rejectingRefreshLease struct {
	err error
}

func (l rejectingRefreshLease) Release() error { return nil }
func (l rejectingRefreshLease) PublishISR(string, string, []byte, ISRPageState) (ISRArtifactInfo, error) {
	return ISRArtifactInfo{}, l.err
}

func TestISRExpiredRefreshNeverFallsBackToUnfencedWrites(t *testing.T) {
	store := &fakeISRStore{}
	cfg := &isrConfig{}
	artifact := isrArtifact{store: store, page: isrRoute{Path: "/posts", File: "posts/index.html"}}
	lost := errors.New("refresh lease expired")
	_, err := cfg.regenerate(artifact, rejectingRefreshLease{lost}, nil, func(w http.ResponseWriter, _ *http.Request, _ bool) {
		_, _ = w.Write([]byte("expired"))
	})
	if !errors.Is(err, lost) || store.writes != 0 || len(store.states) != 0 || len(cfg.variants) != 0 {
		t.Fatalf("expired refresh returned %v, writes=%d states=%d variants=%d", err, store.writes, len(store.states), len(cfg.variants))
	}
}
