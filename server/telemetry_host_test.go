package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"m31labs.dev/gosx/internal/observationcatalog"
	"m31labs.dev/gosx/internal/telemetryerr"
	"m31labs.dev/gosx/internal/telemetryhost"
)

func TestTelemetryHostOfNilApp(t *testing.T) {
	var app *App
	if host := app.TelemetryHost(); host != nil {
		t.Fatalf("a nil App returned the host %v", host)
	}
}

func TestTelemetryHostForwardsToTheApp(t *testing.T) {
	app := New()
	app.Mount("GET /ok", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("ok")) }))
	host := app.TelemetryHost()
	if !host.ConfigurationOpen() {
		t.Fatal("the configuration of a new App is closed")
	}
	var flushed, started int
	var requests []telemetryhost.RequestEvent
	var operations []telemetryhost.OperationEvent
	var catalog []observationcatalog.Pattern
	flush := func(context.Context) error { flushed++; return nil }
	remove, err := host.UseShutdownHook("telemetry", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	var config *telemetryerr.ConfigError
	if _, err := host.UseShutdownHook("telemetry", nil, flush); !errors.As(err, &config) || config.Code != "duplicate_name" {
		t.Fatalf("a second hook of the same name: %v", err)
	}
	remove()
	if _, err := host.UseShutdownHook("telemetry", nil, flush); err != nil {
		t.Fatalf("the removed name is still taken: %v", err)
	}
	if err := host.UseCatalogObserver(func(rows []observationcatalog.Pattern) { catalog = rows }); err != nil {
		t.Fatal(err)
	}
	host.UseOperationObserver(func(event telemetryhost.OperationEvent) { operations = append(operations, event) })
	host.UseRequestObserver(func() { started++ }, func(event telemetryhost.RequestEvent) { requests = append(requests, event) })

	handler := app.Build()
	if host.ConfigurationOpen() {
		t.Fatal("the configuration is still open after Build")
	}
	if len(catalog) == 0 {
		t.Fatal("Build did not report the route patterns")
	}
	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/ok", nil))
	if started != 1 || len(requests) != 1 || requests[0].Status != 200 || requests[0].Path != "/ok" || requests[0].ResponseBytes != 2 {
		t.Fatalf("%d starts and requests %+v", started, requests)
	}
	want := OperationEvent{Component: "isr", Operation: "refresh", Target: "/", Status: "ok", Duration: time.Second, Error: "none"}
	for _, observer := range app.operations {
		observer.ObserveOperation(want)
	}
	if len(operations) != 1 || OperationEvent(operations[0]) != want {
		t.Fatalf("operations = %+v, want %+v", operations, want)
	}
	if err := app.Shutdown(context.Background()); err != nil || flushed != 1 {
		t.Fatalf("Shutdown = %v and %d flushes, want one flush", err, flushed)
	}
}

func TestTelemetryHostRequestObserverAddsNoAllocations(t *testing.T) {
	app := New()
	var starts, ends int
	app.TelemetryHost().UseRequestObserver(func() { starts++ }, func(telemetryhost.RequestEvent) { ends++ })
	leaf := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { MarkObservedRequest(r, "page", "GET /round/{id}") })
	base := ObserveHandler(leaf, []RequestObserver{RequestObserverFunc(func(RequestEvent) {})})
	observed := ObserveHandler(leaf, app.observers)
	r, w := httptest.NewRequest("GET", "/round/1", nil), httptest.NewRecorder()
	before := testing.AllocsPerRun(1000, func() { base.ServeHTTP(w, r) })
	after := testing.AllocsPerRun(1000, func() { observed.ServeHTTP(w, r) })
	if after != before {
		t.Fatalf("the telemetry adapter allocates: %g allocations per request, %g without it", after, before)
	}
	if starts == 0 || starts != ends {
		t.Fatalf("%d starts and %d ends", starts, ends)
	}
}
