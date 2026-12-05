package storage

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
)

// ErrNoBackend is returned by Set and Delete on a Namespaced constructed
// with a nil Backend. Get on such a Namespaced simply reports "not found"
// rather than erroring, matching how a full storage quota or a disabled
// localStorage should look to game code: a normal cache miss, not a fatal
// error.
var ErrNoBackend = errors.New("storage: no backend")

// ErrConflict is returned when a compare-and-swap write observes that the
// underlying durable store changed concurrently (for example from another tab).
var ErrConflict = errors.New("storage: concurrent modification conflict")

// ErrAtomicUnsupported is returned when an operation needs an atomic
// compare-and-write that the backend cannot provide. The operation did not run.
var ErrAtomicUnsupported = errors.New("storage: backend cannot compare and write atomically")

// FreshReader is an optional Backend extension that bypasses tab-local read
// caches and reads the current durable value from the underlying store.
type FreshReader interface {
	ReadFresh(ctx context.Context, key string) (value string, found bool, err error)
}

// DurableSetter is an optional Backend extension that blocks until a write
// is durably committed and verified.
type DurableSetter interface {
	SetDurable(ctx context.Context, key, value string) error
}

// CASBackend is an optional Backend extension that atomically checks and sets a
// key against durable storage.
type CASBackend interface {
	SwapIfMatch(ctx context.Context, key, expectVal string, expectExists bool, newVal string) (actual string, actualExists bool, err error)
}

// ConditionalDeleter is an optional Backend extension that deletes a key only
// while it still holds expectVal, as one atomic step. It returns ErrConflict
// when the key changed or is absent.
type ConditionalDeleter interface {
	DeleteIfMatch(ctx context.Context, key, expectVal string) error
}

// Flusher is an optional Backend extension that awaits pending writes.
type Flusher interface {
	Flush(ctx context.Context) error
}

// Backend is a raw string key/value store. Every method reports failure
// through its return value; a Backend must never panic, even when the
// underlying storage is unavailable (private browsing, quota exceeded,
// disabled by the user).
type Backend interface {
	// Get returns the stored value and true, or "" and false if key is
	// absent or the backend could not be read.
	Get(key string) (string, bool)
	// Set stores value under key, returning a non-nil error if the write
	// failed.
	Set(key, value string) error
	// Delete removes key. Deleting an absent key is not an error.
	Delete(key string) error
}

// Namespaced wraps a Backend with a fixed key prefix so independent features
// sharing one Backend cannot collide.
type Namespaced struct {
	prefix  string
	backend Backend
}

// New wraps backend with prefix. A nil backend is accepted: every read
// reports "not found" and every write returns ErrNoBackend, so a caller can
// construct a Namespaced unconditionally and only decide whether storage is
// wired up in one place.
func New(prefix string, backend Backend) *Namespaced {
	return &Namespaced{prefix: strings.TrimSpace(prefix), backend: backend}
}

// NewDefault wraps prefix around the platform default backend: localStorage
// under GOOS=js/GOARCH=wasm, an in-memory Backend everywhere else (including
// native tests).
func NewDefault(prefix string) *Namespaced {
	return New(prefix, defaultBackend())
}

func (n *Namespaced) key(key string) string {
	if n.prefix == "" {
		return key
	}
	return n.prefix + "." + key
}

// Reader is a Backend that can tell an absent key from storage it cannot
// read (private browsing, a disabled store). BrowserStore is one.
type Reader interface {
	Read(key string) (value string, found bool, err error)
}

// Read returns the stored value for key, whether it was found, and an error
// when the backend cannot be read at all. A backend that is not a Reader
// reports no error; a nil backend reports ErrNoBackend.
func (n *Namespaced) Read(key string) (string, bool, error) {
	if n == nil || n.backend == nil {
		return "", false, ErrNoBackend
	}
	if r, ok := n.backend.(Reader); ok {
		return r.Read(n.key(key))
	}
	value, found := n.backend.Get(n.key(key))
	return value, found, nil
}

// Get returns the stored string value for key.
func (n *Namespaced) Get(key string) (string, bool) {
	if n == nil || n.backend == nil {
		return "", false
	}
	return n.backend.Get(n.key(key))
}

// Set stores value for key.
func (n *Namespaced) Set(key, value string) error {
	if n == nil {
		return ErrNoBackend
	}
	if n.backend == nil {
		return ErrNoBackend
	}
	return n.backend.Set(n.key(key), value)
}

// Delete removes key.
func (n *Namespaced) Delete(key string) error {
	if n == nil {
		return ErrNoBackend
	}
	if n.backend == nil {
		return ErrNoBackend
	}
	return n.backend.Delete(n.key(key))
}

// Backend returns the wrapped Backend (nil when constructed with nil).
func (n *Namespaced) Backend() Backend {
	if n == nil {
		return nil
	}
	return n.backend
}

// ReadFresh bypasses any tab-local cache when the backend implements FreshReader,
// otherwise falling back to Read.
func (n *Namespaced) ReadFresh(ctx context.Context, key string) (string, bool, error) {
	if n == nil || n.backend == nil {
		return "", false, ErrNoBackend
	}
	if fr, ok := n.backend.(FreshReader); ok {
		return fr.ReadFresh(ctx, n.key(key))
	}
	return n.Read(key)
}

// SetDurable writes and verifies durable commit when the backend implements
// DurableSetter, otherwise falling back to Set + Flush.
func (n *Namespaced) SetDurable(ctx context.Context, key, value string) error {
	if n == nil || n.backend == nil {
		return ErrNoBackend
	}
	if ds, ok := n.backend.(DurableSetter); ok {
		return ds.SetDurable(ctx, n.key(key), value)
	}
	if err := n.backend.Set(n.key(key), value); err != nil {
		return err
	}
	return n.Flush(ctx)
}

// SwapIfMatch atomically writes newVal if key's durable value matches
// (expectVal, expectExists). Returns ErrConflict with the observed durable state
// when another writer changed the key concurrently. A backend that is not a
// CASBackend returns ErrAtomicUnsupported and writes nothing.
func (n *Namespaced) SwapIfMatch(ctx context.Context, key, expectVal string, expectExists bool, newVal string) (string, bool, error) {
	if n == nil || n.backend == nil {
		return "", false, ErrNoBackend
	}
	fullKey := n.key(key)
	if cas, ok := n.backend.(CASBackend); ok {
		return cas.SwapIfMatch(ctx, fullKey, expectVal, expectExists, newVal)
	}
	// A read followed by a write races with every other writer, so a backend
	// without an atomic compare-and-write must not pretend to offer one.
	return "", false, ErrAtomicUnsupported
}

// DeleteIfMatch deletes key only while its value is still expectVal. It
// returns ErrConflict when the value changed and ErrAtomicUnsupported when the
// backend cannot delete conditionally.
func (n *Namespaced) DeleteIfMatch(ctx context.Context, key, expectVal string) error {
	if n == nil || n.backend == nil {
		return ErrNoBackend
	}
	if cd, ok := n.backend.(ConditionalDeleter); ok {
		return cd.DeleteIfMatch(ctx, n.key(key), expectVal)
	}
	return ErrAtomicUnsupported
}

// Flush awaits pending durable writes when the backend implements Flusher.
func (n *Namespaced) Flush(ctx context.Context) error {
	if n == nil || n.backend == nil {
		return ErrNoBackend
	}
	if f, ok := n.backend.(Flusher); ok {
		return f.Flush(ctx)
	}
	return nil
}

// GetJSON decodes the JSON value stored at key into T. It returns false if
// the key is absent or the stored value fails to decode.
func GetJSON[T any](n *Namespaced, key string) (T, bool) {
	var value T
	raw, ok := n.Get(key)
	if !ok {
		return value, false
	}
	if err := json.Unmarshal([]byte(raw), &value); err != nil {
		return value, false
	}
	return value, true
}

// SetJSON encodes value as JSON and stores it at key.
func SetJSON[T any](n *Namespaced, key string, value T) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return n.Set(key, string(raw))
}
