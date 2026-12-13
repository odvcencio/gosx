package main

import (
	"testing"

	"m31labs.dev/gosx/room/roomtest"
)

func TestKeyTrackerUsesPhysicalCodesAndAliases(t *testing.T) {
	k := newKeyTracker()
	// Hold W, press Shift, release W: forward clears, boost stays.
	if m := k.event("KeyW", true); m != roomtest.Up {
		t.Fatalf("W down mask = %d", m)
	}
	if m := k.event("ShiftLeft", true); m != roomtest.Up|roomtest.Boost {
		t.Fatalf("Shift down mask = %d", m)
	}
	if m := k.event("KeyW", false); m != roomtest.Boost {
		t.Fatalf("W up while Shift held mask = %d, want boost only", m)
	}
	k.event("ShiftLeft", false)
	// Hold A and ArrowLeft, release A: left stays while ArrowLeft is held.
	k.event("KeyA", true)
	k.event("ArrowLeft", true)
	if m := k.event("KeyA", false); m != roomtest.Left {
		t.Fatalf("A up with ArrowLeft held mask = %d, want left", m)
	}
	k.blur()
	if m := k.mask(); m != 0 {
		t.Fatalf("blur mask = %d, want 0", m)
	}
}

func TestReconnectStoreKeyScopesTokenToEndpoint(t *testing.T) {
	store := map[string]string{}
	keyA := reconnectStoreKey("wss://A.Example/play/ws?x=1", "duel")
	keyB := reconnectStoreKey("wss://b.example/play/ws", "duel")
	if keyA == keyB {
		t.Fatal("different servers share a reconnect store key")
	}
	// The dummy token server A issued is stored under A's key only.
	store[keyA] = "token-a"
	if _, ok := store[keyB]; ok {
		t.Fatal("server B would receive server A's token")
	}
	if store[reconnectStoreKey("wss://a.example/play/ws", "duel")] != "token-a" {
		t.Fatal("returning to server A lost its reconnect token")
	}
	if reconnectStoreKey("wss://a.example/play/ws", "party") == keyA {
		t.Fatal("different modes share a reconnect store key")
	}
}
