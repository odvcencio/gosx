package main

import (
	"net/url"
	"strings"

	"m31labs.dev/gosx/room/roomtest"
)

// codeBits maps physical key codes (event.code) to movement bits. Codes are
// layout- and modifier-independent, unlike event.key, so a key pressed as
// "w" still releases as "w" while Shift is held.
var codeBits = map[string]byte{
	"KeyA": roomtest.Left, "ArrowLeft": roomtest.Left,
	"KeyD": roomtest.Right, "ArrowRight": roomtest.Right,
	"KeyW": roomtest.Up, "ArrowUp": roomtest.Up,
	"KeyS": roomtest.Down, "ArrowDown": roomtest.Down,
	"ShiftLeft": roomtest.Boost, "ShiftRight": roomtest.Boost,
}

// keyTracker tracks held physical keys and derives the action mask from
// them, so releasing one of two keys sharing a bit keeps the bit set while
// the other is still held.
type keyTracker struct {
	held map[string]bool
}

func newKeyTracker() *keyTracker { return &keyTracker{held: map[string]bool{}} }

func (k *keyTracker) event(code string, down bool) byte {
	if _, ok := codeBits[code]; ok {
		if down {
			k.held[code] = true
		} else {
			delete(k.held, code)
		}
	}
	return k.mask()
}

func (k *keyTracker) blur() {
	k.held = map[string]bool{}
}

func (k *keyTracker) mask() byte {
	var m byte
	for code := range k.held {
		m |= codeBits[code]
	}
	return m
}

// reconnectStoreKey scopes the persisted reconnect token to one server
// endpoint and mode, so a token issued by one server is never offered to
// another. The endpoint is canonicalized to scheme, host and path.
func reconnectStoreKey(server, mode string) string {
	if u, err := url.Parse(server); err == nil && u.Host != "" {
		scheme := strings.ToLower(u.Scheme)
		if scheme == "" {
			scheme = "ws"
		}
		return "netsync." + mode + "." + scheme + "://" + strings.ToLower(u.Host) + u.EscapedPath() + ".token"
	}
	return "netsync." + mode + "." + server + ".token"
}
