package route

import (
	"strings"
	"testing"
	"time"
)

func TestFileRouteConfigCachePolicyParsesDurationsAndReportsFieldErrors(t *testing.T) {
	cfg := FileRouteConfig{
		Cache: &FileRouteCacheConfig{
			Public:               boolPointer(true),
			MaxAge:               "45s",
			SMaxAge:              "2m",
			StaleWhileRevalidate: "5m",
			StaleIfError:         "10m",
			Immutable:            boolPointer(true),
		},
	}

	policy, ok, err := cfg.CachePolicy()
	if err != nil {
		t.Fatal(err)
	}
	if !ok {
		t.Fatal("expected cache policy to resolve")
	}
	if !policy.Public || policy.Private {
		t.Fatalf("unexpected public/private policy %+v", policy)
	}
	if policy.MaxAge != 45*time.Second || policy.SMaxAge != 2*time.Minute {
		t.Fatalf("unexpected age durations %+v", policy)
	}
	if policy.StaleWhileRevalidate != 5*time.Minute || policy.StaleIfError != 10*time.Minute {
		t.Fatalf("unexpected stale durations %+v", policy)
	}
	if !policy.Immutable {
		t.Fatalf("expected immutable cache policy, got %+v", policy)
	}

	_, ok, err = (FileRouteConfig{
		Cache: &FileRouteCacheConfig{StaleWhileRevalidate: "not-a-duration"},
	}).CachePolicy()
	if !ok {
		t.Fatal("expected invalid cache config to still report attempted policy resolution")
	}
	if err == nil || !strings.Contains(err.Error(), "cache.staleWhileRevalidate") {
		t.Fatalf("expected staleWhileRevalidate parse error, got %v", err)
	}
}

func boolPointer(value bool) *bool { return &value }
