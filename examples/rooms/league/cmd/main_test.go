package main

import (
	"context"
	"net"
	"net/http"
	"testing"
	"time"
)

func TestServeUntilWaitsForInFlightHandler(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	hs := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		<-release
		w.WriteHeader(http.StatusOK)
	})}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	runnerStopped := make(chan struct{})
	served := make(chan error, 1)
	go func() {
		served <- serveUntil(ctx, hs, ln, func(context.Context) error { close(runnerStopped); return nil })
	}()
	respErr := make(chan error, 1)
	go func() {
		resp, err := http.Get("http://" + ln.Addr().String() + "/")
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				err = http.ErrServerClosed
			}
		}
		respErr <- err
	}()
	<-entered
	cancel()
	select {
	case err := <-served:
		t.Fatalf("serveUntil returned (%v) while handler still running", err)
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	if err := <-respErr; err != nil {
		t.Fatalf("in-flight request failed: %v", err)
	}
	select {
	case err := <-served:
		if err != nil {
			t.Fatalf("serveUntil err = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("serveUntil did not return after handler released")
	}
	select {
	case <-runnerStopped:
	default:
		t.Fatal("runner was not stopped")
	}
}
