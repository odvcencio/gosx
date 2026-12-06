package server

import (
	"crypto/tls"
	"reflect"
	"testing"
)

func TestDefaultTLSConfig(t *testing.T) {
	cfg := DefaultTLSConfig()
	if cfg == nil {
		t.Fatal("DefaultTLSConfig returned nil")
	}
	if cfg.MinVersion != tls.VersionTLS13 {
		t.Fatalf("MinVersion = %#x, want VersionTLS13 (%#x)", cfg.MinVersion, tls.VersionTLS13)
	}
	wantCurves := []tls.CurveID{tls.X25519MLKEM768, tls.X25519, tls.CurveP256}
	if !reflect.DeepEqual(cfg.CurvePreferences, wantCurves) {
		t.Fatalf("CurvePreferences = %v, want %v", cfg.CurvePreferences, wantCurves)
	}
	// The post-quantum hybrid must be first / present so Go 1.26 does not
	// silently downgrade standalone HTTPS deployments.
	if len(cfg.CurvePreferences) == 0 || cfg.CurvePreferences[0] != tls.X25519MLKEM768 {
		t.Fatalf("first CurvePreference = %v, want X25519MLKEM768", cfg.CurvePreferences)
	}
}

func TestDefaultTLSConfigFreshInstance(t *testing.T) {
	a := DefaultTLSConfig()
	b := DefaultTLSConfig()
	if a == b {
		t.Fatal("DefaultTLSConfig should return a fresh *tls.Config each call")
	}
	a.CurvePreferences[0] = tls.CurveP521
	a.MinVersion = tls.VersionTLS12
	if b.CurvePreferences[0] != tls.X25519MLKEM768 {
		t.Fatal("mutating one config affected another (shared slice)")
	}
	if b.MinVersion != tls.VersionTLS13 {
		t.Fatal("mutating one config affected another (shared config)")
	}
}
