// Package telemetryhost is the seam between an application and package
// telemetry. server.App hands out a Host, and telemetry attaches to it, so
// neither package imports the other.
package telemetryhost

import (
	"context"
	"net/http"
	"time"

	"m31labs.dev/gosx/internal/observationcatalog"
)

// Host is the part of an application that telemetry attaches to. Attach before
// the application is built.
type Host interface {
	// ConfigurationOpen reports whether observers can still be attached.
	ConfigurationOpen() bool
	// UseShutdownHook reserves a unique name. The returned function gives the
	// name back; it only takes effect while the configuration is open.
	UseShutdownHook(name string, signal func(context.Context), flush func(context.Context) error) (func(), error)
	// UseCatalogObserver registers a callback for the route patterns.
	UseCatalogObserver(func([]observationcatalog.Pattern)) error
	// UseOperationObserver registers a callback for operations.
	UseOperationObserver(func(OperationEvent))
	// UseRequestObserver registers a callback for the start of each request and
	// one for its end.
	UseRequestObserver(start func(), done func(RequestEvent))
}

// OperationEvent has the fields of server.OperationEvent, in the same order, so
// that one converts into the other.
type OperationEvent struct {
	Component string
	Operation string
	Target    string
	Status    string
	Duration  time.Duration
	Error     string
}

// RequestEvent has the fields of server.RequestEvent, in the same order, so that
// one converts into the other.
type RequestEvent struct {
	Request       *http.Request
	ID            string
	Method        string
	Path          string
	Pattern       string
	Kind          string
	Status        int
	Duration      time.Duration
	ResponseBytes int64
	Hijacked      bool
}
