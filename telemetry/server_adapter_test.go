package telemetry

import (
	"m31labs.dev/gosx/internal/telemetryhost"
	"m31labs.dev/gosx/server"
	"m31labs.dev/gosx/sim"
)

var (
	_ App          = (*server.App)(nil)
	_ sim.Observer = simObserver{}
)

// requestObserver stands in for the adapter that server.App puts in front of a
// Telemetry, for tests that call server.ObserveHandler without an App.
type requestObserver struct{ owner *Telemetry }

func (o requestObserver) ObserveRequestStart() { o.owner.observeRequestStart() }

func (o requestObserver) Observe(e server.RequestEvent) {
	o.owner.observeRequestEnd(telemetryhost.RequestEvent(e))
}
