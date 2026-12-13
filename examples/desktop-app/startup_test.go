package main

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestFinishStartupCancelsPendingStartAndStopsNothing(t *testing.T) {
	started := make(chan struct{})
	cancelled := make(chan struct{})
	start := func(ctx context.Context) (string, error) {
		close(started)
		<-ctx.Done()
		close(cancelled)
		return "", ctx.Err()
	}
	var ready, stopped []string
	cancel, out := beginStartup(context.Background(), start, func(v string) { ready = append(ready, v) }, nil)
	<-started
	done := make(chan struct{})
	go func() {
		finishStartup(cancel, out, func(v string) { stopped = append(stopped, v) })
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("finishStartup did not return after cancelling pending start")
	}
	select {
	case <-cancelled:
	default:
		t.Fatal("start never observed cancellation")
	}
	if len(ready) != 0 || len(stopped) != 0 {
		t.Fatalf("ready=%v stopped=%v, want both empty", ready, stopped)
	}
}

func TestFinishStartupStopsStartedValue(t *testing.T) {
	start := func(ctx context.Context) (string, error) { return "engine", nil }
	var ready []string
	cancel, out := beginStartup(context.Background(), start, func(v string) { ready = append(ready, v) }, nil)
	time.Sleep(50 * time.Millisecond) // let startup succeed first
	var stopped []string
	finishStartup(cancel, out, func(v string) { stopped = append(stopped, v) })
	if len(ready) != 1 || ready[0] != "engine" {
		t.Fatalf("ready = %v", ready)
	}
	if len(stopped) != 1 || stopped[0] != "engine" {
		t.Fatalf("stopped = %v, want the started value stopped", stopped)
	}
}

func TestBeginStartupReportsGenuineFailure(t *testing.T) {
	boom := errors.New("boom")
	start := func(context.Context) (string, error) { return "", boom }
	errCh := make(chan error, 1)
	cancel, out := beginStartup(context.Background(), start, nil, func(err error) { errCh <- err })
	defer cancel()
	select {
	case err := <-errCh:
		if !errors.Is(err, boom) {
			t.Fatalf("onErr = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("onErr not called")
	}
	<-out
}
