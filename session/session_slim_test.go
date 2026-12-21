package session

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSessionSlimLoadDefersMapsUntilNeeded(t *testing.T) {
	manager := MustNew("session-slim-test-secret-value", Options{})

	store := manager.load(httptest.NewRequest(http.MethodGet, "/", nil))
	if store.values != nil || store.incomingFlashes != nil || store.outgoingFlashes != nil {
		t.Fatalf("empty load maps = (%v, %v, %v), want all nil", store.values, store.incomingFlashes, store.outgoingFlashes)
	}

	cookieValue, err := manager.encode(&Store{manager: manager})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.AddCookie(&http.Cookie{Name: manager.opts.CookieName, Value: cookieValue})
	loaded := manager.load(req)
	if !loaded.existing {
		t.Fatal("valid cookie was not recognized")
	}
	if loaded.values != nil || loaded.incomingFlashes != nil || loaded.outgoingFlashes != nil {
		t.Fatalf("valid empty-cookie maps = (%v, %v, %v), want all nil", loaded.values, loaded.incomingFlashes, loaded.outgoingFlashes)
	}

	_ = loaded.Value("missing")
	_ = loaded.String("missing")
	_ = loaded.Values()
	_ = loaded.Flashes("missing")
	_ = loaded.AllFlashes()
	if loaded.values != nil || loaded.incomingFlashes != nil || loaded.outgoingFlashes != nil {
		t.Fatal("read-only access allocated an internal map")
	}
	if loaded.Values() == nil || loaded.AllFlashes() == nil {
		t.Fatal("empty public copy methods must continue returning non-nil maps")
	}
}

func TestSessionSlimWriteMethodsInitializeMaps(t *testing.T) {
	manager := MustNew("session-slim-write-secret-value", Options{})

	values := manager.load(nil)
	values.Set("key", "value")
	if values.values["key"] != "value" {
		t.Fatalf("Set did not initialize values: %#v", values.values)
	}

	deleted := manager.load(nil)
	deleted.Delete("missing")
	if deleted.values == nil || !deleted.dirty {
		t.Fatalf("Delete boundary = map %v dirty %v, want initialized and dirty", deleted.values, deleted.dirty)
	}

	flashes := manager.load(nil)
	flashes.AddFlash("notice", "saved")
	if got := flashes.outgoingFlashes["notice"]; len(got) != 1 || got[0] != "saved" {
		t.Fatalf("AddFlash did not initialize outgoing flashes: %#v", flashes.outgoingFlashes)
	}
}

func TestSessionSlimCachesV3KeysForCurrentAndPreviousSecrets(t *testing.T) {
	previous := "session-slim-previous-secret-value"
	manager := MustNew("session-slim-current-secret-value", Options{
		Encrypt:         true,
		PreviousSecrets: []string{previous},
	})
	if len(manager.v3Keys) != 2 {
		t.Fatalf("cached key pairs = %d, want current plus previous", len(manager.v3Keys))
	}
	for i, secret := range [][]byte{manager.secret, manager.previousSecrets[0]} {
		want, err := deriveSessionV3Keys(secret)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(manager.v3Keys[i].encryption, want.encryption) || !bytes.Equal(manager.v3Keys[i].signing, want.signing) {
			t.Fatalf("cached key pair %d does not match its secret", i)
		}
	}

	oldManager := MustNew(previous, Options{Encrypt: true})
	oldCookie, err := oldManager.encode(&Store{manager: oldManager, values: map[string]any{"team": "platform"}})
	if err != nil {
		t.Fatal(err)
	}
	envelope, refresh, err := manager.decodeCookie(oldCookie)
	if err != nil {
		t.Fatalf("decode previous-secret cookie: %v", err)
	}
	if !refresh || envelope.Values["team"] != "platform" {
		t.Fatalf("previous-secret decode = values %#v refresh %v", envelope.Values, refresh)
	}
}

func BenchmarkSessionSlimLoadNoCookie(b *testing.B) {
	manager := MustNew("session-slim-bench-secret-value", Options{})
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = manager.load(req)
	}
}

func BenchmarkSessionSlimLoadValidEncryptedCookieReadOnly(b *testing.B) {
	manager := MustNew("session-slim-encrypted-bench-secret-value", Options{Encrypt: true})
	cookieValue, err := manager.encode(&Store{manager: manager, values: map[string]any{"team": "platform"}})
	if err != nil {
		b.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.AddCookie(&http.Cookie{Name: manager.opts.CookieName, Value: cookieValue})
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		store := manager.load(req)
		if store.Value("team") != "platform" {
			b.Fatal("valid session value was not loaded")
		}
	}
}
