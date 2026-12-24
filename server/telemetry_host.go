package server

import (
	"context"

	"m31labs.dev/gosx/internal/observationcatalog"
	"m31labs.dev/gosx/internal/telemetryhost"
)

// TelemetryHost returns the view of the App that telemetry.Enable attaches to.
// It is nil for a nil App. Pass the App itself to telemetry.Enable; there is no
// need to call this method.
func (a *App) TelemetryHost() telemetryhost.Host {
	if a == nil {
		return nil
	}
	return appTelemetryHost{app: a}
}

type appTelemetryHost struct{ app *App }

func (h appTelemetryHost) ConfigurationOpen() bool { return h.app.ConfigurationOpen() }

func (h appTelemetryHost) UseShutdownHook(name string, signal func(context.Context), flush func(context.Context) error) (func(), error) {
	return h.app.UseShutdownHook(name, ShutdownHooks{Signal: signal, Flush: flush})
}

func (h appTelemetryHost) UseCatalogObserver(observe func([]observationcatalog.Pattern)) error {
	return h.app.UseObservationCatalogObserver(telemetryCatalogObserver(observe))
}

func (h appTelemetryHost) UseOperationObserver(observe func(telemetryhost.OperationEvent)) {
	h.app.UseOperationObserver(OperationObserverFunc(func(event OperationEvent) {
		observe(telemetryhost.OperationEvent(event))
	}))
}

func (h appTelemetryHost) UseRequestObserver(start func(), done func(telemetryhost.RequestEvent)) {
	h.app.UseObserver(telemetryRequestObserver{start: start, done: done})
}

type telemetryCatalogObserver func([]observationcatalog.Pattern)

func (observe telemetryCatalogObserver) ObserveCatalog(rows []ObservationPattern) { observe(rows) }

type telemetryRequestObserver struct {
	start func()
	done  func(telemetryhost.RequestEvent)
}

func (o telemetryRequestObserver) ObserveRequestStart() { o.start() }

func (o telemetryRequestObserver) Observe(event RequestEvent) {
	o.done(telemetryhost.RequestEvent(event))
}
