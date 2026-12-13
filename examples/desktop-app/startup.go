package main

import "context"

// startupOutcome is the result of one asynchronous startup (a sidecar
// engine process, in runHost).
type startupOutcome[T any] struct {
	value T
	err   error
}

// beginStartup runs start with a cancellable context in a goroutine. On
// success ready is called with the started value; on failure onErr is
// called unless the failure is the context being cancelled by
// finishStartup.
func beginStartup[T any](ctx context.Context, start func(context.Context) (T, error), ready func(T), onErr func(error)) (context.CancelFunc, <-chan startupOutcome[T]) {
	ctx, cancel := context.WithCancel(ctx)
	out := make(chan startupOutcome[T], 1)
	go func() {
		v, err := start(ctx)
		if err != nil {
			if ctx.Err() == nil && onErr != nil {
				onErr(err)
			}
		} else if ready != nil {
			ready(v)
		}
		out <- startupOutcome[T]{value: v, err: err}
	}()
	return cancel, out
}

// finishStartup cancels the startup context and waits for the startup
// goroutine to report, stopping the value if startup succeeded. Cancelling
// a still-starting process is the starter's contract (sidecar.Start stops
// the process when its context is cancelled during the readiness wait), so
// no successfully started process is left running.
func finishStartup[T any](cancel context.CancelFunc, out <-chan startupOutcome[T], stop func(T)) {
	cancel()
	o := <-out
	if o.err == nil && stop != nil {
		stop(o.value)
	}
}
