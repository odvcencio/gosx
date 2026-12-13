//go:build browser

package perf

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestQueryMemoryStatsCountsEventListeners(t *testing.T) {
	d := requireDriver(t, 15*time.Second)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!doctype html><html><body><div id="fixture">x</div></body></html>`)
	}))
	defer srv.Close()
	if err := d.Navigate(srv.URL); err != nil {
		t.Fatalf("navigate: %v", err)
	}
	if err := d.WaitReady(); err != nil {
		t.Fatalf("wait ready: %v", err)
	}
	before, err := QueryMemoryStats(d)
	if err != nil {
		t.Fatalf("QueryMemoryStats before: %v", err)
	}
	if err := d.Evaluate(`(function(){
		var el = document.getElementById('fixture');
		for (var i = 0; i < 5; i++) el.addEventListener('click-' + i, function(){});
		window.__retainedFixture = el;
	})()`, nil); err != nil {
		t.Fatalf("attach listeners: %v", err)
	}
	after, err := QueryMemoryStats(d)
	if err != nil {
		t.Fatalf("QueryMemoryStats after: %v", err)
	}
	if after.ListenerCount <= before.ListenerCount {
		t.Fatalf("listenerCount = %d -> %d, want an increase after attaching 5 listeners", before.ListenerCount, after.ListenerCount)
	}
	if delta := after.ListenerCount - before.ListenerCount; delta < 5 {
		t.Fatalf("listenerCount delta = %d, want at least 5 (%d -> %d)", delta, before.ListenerCount, after.ListenerCount)
	}
}
