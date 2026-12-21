package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"m31labs.dev/gosx"
)

type streamWriterTestResponseWriter struct {
	header         http.Header
	mu             sync.Mutex
	body           bytes.Buffer
	writes         int
	status         int
	writeErr       error
	flushSnapshots chan string
}

func newStreamWriterTestResponseWriter() *streamWriterTestResponseWriter {
	return &streamWriterTestResponseWriter{header: make(http.Header)}
}

func (w *streamWriterTestResponseWriter) Header() http.Header { return w.header }

func (w *streamWriterTestResponseWriter) WriteHeader(status int) { w.status = status }

func (w *streamWriterTestResponseWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.writes++
	if w.writeErr != nil {
		return 0, w.writeErr
	}
	return w.body.Write(p)
}

func (w *streamWriterTestResponseWriter) Flush() {
	w.mu.Lock()
	snapshot := w.body.String()
	w.mu.Unlock()
	if w.flushSnapshots != nil {
		select {
		case w.flushSnapshots <- snapshot:
		default:
		}
	}
}

func (w *streamWriterTestResponseWriter) bodyString() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.body.String()
}

func (w *streamWriterTestResponseWriter) writeCount() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.writes
}

func TestStreamShellStreamsSSRToWriterBeforeDeferredCompletion(t *testing.T) {
	registry := NewDeferredRegistry()
	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(release) })

	shell := gosx.El("main",
		gosx.Text("stream-shell"),
		registry.Defer(gosx.Text("stream-fallback"), func() (gosx.Node, error) {
			close(started)
			<-release
			return gosx.Text("stream-resolved"), nil
		}),
	)
	writer := newStreamWriterTestResponseWriter()
	writer.flushSnapshots = make(chan string, 4)
	done := make(chan struct{})
	go func() {
		defer close(done)
		StreamShell(writer, HTMLResponse{
			Request:  httptest.NewRequest(http.MethodGet, "/", nil),
			Deferred: registry,
			Head:     gosx.El("title", gosx.Text("stream-head")),
			Shell:    shell,
		})
	}()

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("deferred resolver did not start")
	}
	var firstFlush string
	select {
	case firstFlush = <-writer.flushSnapshots:
	case <-time.After(3 * time.Second):
		t.Fatal("stream did not flush the shell through io.Writer")
	}
	for _, want := range []string{"stream-head", "stream-shell", "stream-fallback"} {
		if !strings.Contains(firstFlush, want) {
			t.Fatalf("first flush missing %q: %q", want, firstFlush)
		}
	}
	if strings.Contains(firstFlush, "stream-resolved") {
		t.Fatalf("deferred content appeared before its resolver completed: %q", firstFlush)
	}

	releaseOnce.Do(func() { close(release) })
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("stream did not finish after the resolver completed")
	}
	if body := writer.bodyString(); !strings.Contains(body, "stream-resolved") {
		t.Fatalf("streamed output missing deferred result: %q", body)
	}
	if writer.writeCount() == 0 {
		t.Fatal("StreamShell did not write SSR output to the response writer")
	}
}

func TestStreamShellBoundsConcurrentDeferredResolvers(t *testing.T) {
	const blocksCount = maxDeferredWorkers * 3
	var active atomic.Int32
	var peak atomic.Int32
	started := make(chan struct{}, blocksCount)
	release := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(release) })

	blocks := make([]deferredBlock, blocksCount)
	for i := range blocks {
		blocks[i] = deferredBlock{
			id: fmt.Sprintf("slot-%d", i),
			resolve: func() (gosx.Node, error) {
				current := active.Add(1)
				for old := peak.Load(); current > old; old = peak.Load() {
					if peak.CompareAndSwap(old, current) {
						break
					}
				}
				started <- struct{}{}
				<-release
				active.Add(-1)
				return gosx.Text("done"), nil
			},
		}
	}

	chunks := startDeferredBlocks(context.Background(), blocks)
	for i := 0; i < maxDeferredWorkers; i++ {
		select {
		case <-started:
		case <-time.After(3 * time.Second):
			t.Fatal("expected all deferred worker slots to become active")
		}
	}
	releaseOnce.Do(func() { close(release) })
	for i := 0; i < blocksCount; i++ {
		select {
		case <-chunks:
		case <-time.After(3 * time.Second):
			t.Fatalf("received fewer than %d deferred chunks", blocksCount)
		}
	}
	if got := peak.Load(); got > maxDeferredWorkers {
		t.Fatalf("peak active deferred resolvers = %d, exceeds limit %d", got, maxDeferredWorkers)
	}
	if got := peak.Load(); got != maxDeferredWorkers {
		t.Fatalf("peak active deferred resolvers = %d, want worker limit %d", got, maxDeferredWorkers)
	}
}

func TestStreamShellBoundsGlobalDeferredResolvers(t *testing.T) {
	const requests = MaxGlobalDeferredWorkers * 2
	started := make(chan struct{}, requests)
	release := make(chan struct{})
	var active atomic.Int32
	var peak atomic.Int32
	var wg sync.WaitGroup

	for range requests {
		wg.Go(func() {
			block := deferredBlock{resolve: func() (gosx.Node, error) {
				current := active.Add(1)
				for old := peak.Load(); current > old; old = peak.Load() {
					if peak.CompareAndSwap(old, current) {
						break
					}
				}
				started <- struct{}{}
				<-release
				active.Add(-1)
				return gosx.Text("done"), nil
			}}
			chunks := startDeferredBlocks(context.Background(), []deferredBlock{block})
			if chunks != nil {
				<-chunks
			}
		})
	}
	for range MaxGlobalDeferredWorkers {
		select {
		case <-started:
		case <-time.After(3 * time.Second):
			close(release)
			wg.Wait()
			t.Fatal("global deferred worker slots did not become active")
		}
	}
	if got := peak.Load(); got != MaxGlobalDeferredWorkers {
		close(release)
		wg.Wait()
		t.Fatalf("peak active deferred resolvers = %d, want global limit %d", got, MaxGlobalDeferredWorkers)
	}
	close(release)
	wg.Wait()
	if got := peak.Load(); got > MaxGlobalDeferredWorkers {
		t.Fatalf("peak active deferred resolvers = %d, exceeds global limit %d", got, MaxGlobalDeferredWorkers)
	}
}

func TestStreamShellEscapingMatchesBufferedWriteHTML(t *testing.T) {
	resolved := gosx.El("p", gosx.Text(`<img src=x onerror=alert(1)>&`))
	buffered := httptest.NewRecorder()
	WriteHTML(buffered, HTMLResponse{Node: resolved})

	registry := NewDeferredRegistry()
	streamNode := registry.Defer(gosx.Text("waiting"), func() (gosx.Node, error) {
		return resolved, nil
	})
	streamed := httptest.NewRecorder()
	WriteHTML(streamed, HTMLResponse{
		Request:     httptest.NewRequest(http.MethodGet, "/", nil),
		Node:        streamNode,
		Deferred:    registry,
		StreamShell: true,
	})

	want := buffered.Body.String()
	got := streamed.Body.String()
	if !strings.Contains(got, want) {
		t.Fatalf("streamed chunk did not preserve buffered HTML escaping; expected %q in %q", want, got)
	}
	if strings.Contains(got, `<img src=x onerror=alert(1)>`) {
		t.Fatalf("streamed chunk emitted unescaped text as markup: %q", got)
	}
}

func TestStreamShellResolverErrorIsRenderedSafely(t *testing.T) {
	registry := NewDeferredRegistry()
	node := registry.Defer(gosx.Text("waiting"), func() (gosx.Node, error) {
		return gosx.Node{}, errors.New(`<img src=x onerror=alert(1)>`)
	})
	writer := httptest.NewRecorder()
	WriteHTML(writer, HTMLResponse{
		Request:     httptest.NewRequest(http.MethodGet, "/", nil),
		Node:        node,
		Deferred:    registry,
		StreamShell: true,
	})
	body := writer.Body.String()
	if !strings.Contains(body, `data-gosx-stream-error="true"`) || !strings.Contains(body, `&lt;img src=x onerror=alert(1)&gt;`) {
		t.Fatalf("resolver error was not rendered as escaped error content: %q", body)
	}
	if strings.Contains(body, `<img src=x onerror=alert(1)>`) {
		t.Fatalf("resolver error was emitted as markup: %q", body)
	}
}

func TestStreamShellStopsAfterResponseWriterError(t *testing.T) {
	writer := newStreamWriterTestResponseWriter()
	writer.writeErr = errors.New("write failed")
	var bodyCalls atomic.Int32
	StreamShell(writer, HTMLResponse{
		Request: httptest.NewRequest(http.MethodGet, "/", nil),
		Shell:   gosx.El("main", gosx.Text("write failure")),
		BodyFunc: func() gosx.Node {
			bodyCalls.Add(1)
			return gosx.Text("must not render")
		},
	})
	if got := bodyCalls.Load(); got != 0 {
		t.Fatalf("BodyFunc called %d times after response writer failed", got)
	}
}

func TestStreamShellDoesNotWriteForCanceledRequest(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	writer := newStreamWriterTestResponseWriter()
	StreamShell(writer, HTMLResponse{
		Request: httptest.NewRequest(http.MethodGet, "/", nil).WithContext(ctx),
		Head:    gosx.El("title", gosx.Text("must not write")),
		Shell:   gosx.Text("must not write"),
	})
	if got := writer.writeCount(); got != 0 {
		t.Fatalf("canceled response wrote %d body chunks", got)
	}
}
