package storage

import (
	"context"
	"errors"
	"sort"
	"strings"
	"sync"
)

// KeyLister is an optional Backend extension implemented by MemoryBackend,
// BrowserStore, and IndexedDBStore for prefix enumeration.
type KeyLister interface {
	Backend
	Keys(prefix string, limit int) ([]string, error)
}

// IndexedDBOptions configures an IndexedDBStore.
type IndexedDBOptions struct {
	// StoreName names the IndexedDB object store. Empty uses "kv".
	StoreName string
	// Fallback is used transparently when IndexedDB is unavailable or blocked
	// (e.g., private browsing or native non-browser builds without an explicit store).
	Fallback Backend
}

type idbOpKind uint8

const (
	idbOpSet idbOpKind = iota + 1
	idbOpDelete
	idbOpFlush
	idbOpReadFresh
	idbOpSetDurable
	idbOpSwapIfMatch
	idbOpRefresh
)

type idbOpResult struct {
	value  string
	exists bool
	err    error
}

type idbOp struct {
	kind         idbOpKind
	key          string
	value        string
	expectVal    string
	expectExists bool
	done         chan error
	resCh        chan idbOpResult
}

// IndexedDBStore is a synchronous-API storage.Backend backed by an in-memory
// read-through cache synced asynchronously to browser IndexedDB (or an
// in-memory/fallback backend on native platforms and blocked browsers).
//
// Reads never block on IndexedDB IPC; writes update the in-memory cache
// immediately and queue durable readwrite transactions in order. Call Flush to
// await durable commit or Migrate/MigratePrefix to copy keys from localStorage.
type IndexedDBStore struct {
	mu        sync.RWMutex
	dbName    string
	storeName string
	fallback  Backend
	cache     map[string]string
	dirty     map[string]struct{}
	hydrated  bool
	unavail   bool
	closed    bool
	openErr   error
	lastErr   error

	readyCh  chan struct{}
	closeCh  chan struct{}
	loopDone chan struct{}
	opCh     chan idbOp
	closeMu  sync.Mutex
}

var errIndexedDBClosed = errors.New("storage: indexedDB store closed")

func newIndexedDBStore(dbName string, opts ...IndexedDBOptions) *IndexedDBStore {
	var opt IndexedDBOptions
	if len(opts) > 0 {
		opt = opts[0]
	}
	name := strings.TrimSpace(dbName)
	if name == "" {
		name = "gosx-kv"
	}
	storeName := strings.TrimSpace(opt.StoreName)
	if storeName == "" {
		storeName = "kv"
	}
	return &IndexedDBStore{
		dbName:    name,
		storeName: storeName,
		fallback:  opt.Fallback,
		cache:     make(map[string]string),
		dirty:     make(map[string]struct{}),
		readyCh:   make(chan struct{}),
		closeCh:   make(chan struct{}),
		loopDone:  make(chan struct{}),
		opCh:      make(chan idbOp, 256),
	}
}

// OpenIndexedDBAsync opens dbName asynchronously. The returned store is usable
// immediately via its in-memory cache (and Fallback if configured), preserves
// early writes during hydration, and exposes Ready()/AwaitReady() for startup sync.
func OpenIndexedDBAsync(dbName string, opts ...IndexedDBOptions) *IndexedDBStore {
	s := newIndexedDBStore(dbName, opts...)
	go s.start()
	return s
}

// OpenIndexedDB opens dbName and waits for initial hydration (or ctx cancellation).
// When IndexedDB is unavailable without a Fallback, OpenIndexedDB still returns
// the store along with ErrStorageUnavailable so callers can inspect or swap backends.
func OpenIndexedDB(ctx context.Context, dbName string, opts ...IndexedDBOptions) (*IndexedDBStore, error) {
	s := OpenIndexedDBAsync(dbName, opts...)
	if err := s.AwaitReady(ctx); err != nil {
		return s, err
	}
	return s, nil
}

// Ready returns a channel closed once initial open and hydration complete.
func (s *IndexedDBStore) Ready() <-chan struct{} {
	return s.readyCh
}

// AwaitReady blocks until initial hydration finishes or ctx is canceled.
func (s *IndexedDBStore) AwaitReady(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case <-s.readyCh:
		s.mu.RLock()
		err := s.openErr
		unavail := s.unavail
		hasFallback := s.fallback != nil
		s.mu.RUnlock()
		if unavail && hasFallback {
			return nil
		}
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Available reports whether IndexedDB opened cleanly (false when unavailable
// or fallen back to Fallback).
func (s *IndexedDBStore) Available() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.hydrated && !s.unavail && !s.closed
}

// LastError returns the most recent asynchronous IndexedDB transaction error.
func (s *IndexedDBStore) LastError() error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.lastErr != nil {
		return s.lastErr
	}
	return s.openErr
}

// Read implements Reader.
func (s *IndexedDBStore) Read(key string) (string, bool, error) {
	if s == nil {
		return "", false, ErrNoBackend
	}
	s.mu.RLock()
	v, ok := s.cache[key]
	unavail := s.unavail
	fb := s.fallback
	openErr := s.openErr
	s.mu.RUnlock()
	if ok {
		return v, true, nil
	}
	if unavail {
		if fb != nil {
			if r, isReader := fb.(Reader); isReader {
				return r.Read(key)
			}
			fv, fok := fb.Get(key)
			return fv, fok, nil
		}
		if openErr != nil {
			return "", false, openErr
		}
		return "", false, ErrStorageUnavailable
	}
	return "", false, nil
}

// Get implements Backend.
func (s *IndexedDBStore) Get(key string) (string, bool) {
	v, ok, err := s.Read(key)
	return v, ok && err == nil
}

// Set implements Backend.
func (s *IndexedDBStore) Set(key, value string) error {
	if s == nil {
		return ErrNoBackend
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errIndexedDBClosed
	}
	s.cache[key] = value
	if !s.hydrated {
		s.dirty[key] = struct{}{}
	}
	unavail := s.unavail
	fb := s.fallback
	openErr := s.openErr
	s.mu.Unlock()

	if fb != nil && unavail {
		return fb.Set(key, value)
	}
	if unavail {
		if openErr != nil {
			return openErr
		}
		return ErrStorageUnavailable
	}
	return s.enqueue(idbOp{kind: idbOpSet, key: key, value: value})
}

// Delete implements Backend.
func (s *IndexedDBStore) Delete(key string) error {
	if s == nil {
		return ErrNoBackend
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errIndexedDBClosed
	}
	delete(s.cache, key)
	if !s.hydrated {
		s.dirty[key] = struct{}{}
	}
	unavail := s.unavail
	fb := s.fallback
	openErr := s.openErr
	s.mu.Unlock()

	if fb != nil && unavail {
		return fb.Delete(key)
	}
	if unavail {
		if openErr != nil {
			return openErr
		}
		return ErrStorageUnavailable
	}
	return s.enqueue(idbOp{kind: idbOpDelete, key: key})
}

// Keys lists sorted keys matching prefix when total entries do not exceed limit.
func (s *IndexedDBStore) Keys(prefix string, limit int) ([]string, error) {
	if limit <= 0 {
		return nil, ErrKeyLimit
	}
	if s == nil {
		return nil, ErrNoBackend
	}
	s.mu.RLock()
	unavail := s.unavail
	fb := s.fallback
	openErr := s.openErr
	if !unavail || fb == nil {
		if len(s.cache) > limit {
			s.mu.RUnlock()
			return nil, ErrKeyLimit
		}
		var out []string
		for k := range s.cache {
			if strings.HasPrefix(k, prefix) {
				out = append(out, k)
			}
		}
		s.mu.RUnlock()
		if unavail && openErr != nil {
			return nil, openErr
		}
		sort.Strings(out)
		return out, nil
	}
	s.mu.RUnlock()

	if lister, ok := fb.(KeyLister); ok {
		return lister.Keys(prefix, limit)
	}
	return nil, ErrStorageUnavailable
}

func (s *IndexedDBStore) enqueue(op idbOp) error {
	select {
	case s.opCh <- op:
		return nil
	case <-s.closeCh:
		return errIndexedDBClosed
	}
}

func (s *IndexedDBStore) dispatchOp(ctx context.Context, op idbOp) (idbOpResult, error) {
	if s == nil {
		return idbOpResult{}, ErrNoBackend
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := s.AwaitReady(ctx); err != nil {
		return idbOpResult{}, err
	}
	s.mu.RLock()
	closed := s.closed
	s.mu.RUnlock()
	if closed {
		return idbOpResult{}, errIndexedDBClosed
	}
	resCh := make(chan idbOpResult, 1)
	op.resCh = resCh
	if err := s.enqueue(op); err != nil {
		return idbOpResult{}, err
	}
	select {
	case res := <-resCh:
		return res, res.err
	case <-s.loopDone:
		err := s.LastError()
		if err == nil {
			err = errIndexedDBClosed
		}
		return idbOpResult{err: err}, err
	case <-ctx.Done():
		return idbOpResult{}, ctx.Err()
	}
}

// ReadFresh bypasses tab-local cache and reads key directly from durable
// IndexedDB (or Fallback when unavailable), refreshing s.cache to match.
func (s *IndexedDBStore) ReadFresh(ctx context.Context, key string) (string, bool, error) {
	if s == nil {
		return "", false, ErrNoBackend
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := s.AwaitReady(ctx); err != nil {
		return "", false, err
	}
	s.mu.RLock()
	unavail := s.unavail
	fb := s.fallback
	openErr := s.openErr
	s.mu.RUnlock()
	if unavail {
		if fb == nil {
			if openErr != nil {
				return "", false, openErr
			}
			return "", false, ErrStorageUnavailable
		}
		return s.readFromFallbackLocked(ctx, key)
	}
	res, err := s.dispatchOp(ctx, idbOp{kind: idbOpReadFresh, key: key})
	if err != nil {
		return "", false, err
	}
	return res.value, res.exists, nil
}

func (s *IndexedDBStore) readFromFallbackLocked(ctx context.Context, key string) (string, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fb := s.fallback
	if fb == nil {
		return "", false, ErrStorageUnavailable
	}
	var val string
	var ok bool
	var err error
	if fr, isFR := fb.(FreshReader); isFR {
		val, ok, err = fr.ReadFresh(ctx, key)
	} else if r, isR := fb.(Reader); isR {
		val, ok, err = r.Read(key)
	} else {
		val, ok = fb.Get(key)
	}
	if err == nil {
		if ok {
			s.cache[key] = val
		} else {
			delete(s.cache, key)
		}
	}
	return val, ok, err
}

// SetDurable writes key and blocks until the IndexedDB transaction commits and
// post-commit readback confirms the stored value. On error (e.g. QuotaExceeded
// or transaction abort), s.cache[key] is restored to the actual persisted state.
func (s *IndexedDBStore) SetDurable(ctx context.Context, key, value string) error {
	if s == nil {
		return ErrNoBackend
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := s.AwaitReady(ctx); err != nil {
		return err
	}
	s.mu.RLock()
	unavail := s.unavail
	fb := s.fallback
	openErr := s.openErr
	s.mu.RUnlock()
	if unavail {
		if fb == nil {
			if openErr != nil {
				return openErr
			}
			return ErrStorageUnavailable
		}
		var err error
		if ds, ok := fb.(DurableSetter); ok {
			err = ds.SetDurable(ctx, key, value)
		} else {
			err = fb.Set(key, value)
		}
		if err == nil {
			s.mu.Lock()
			s.cache[key] = value
			s.mu.Unlock()
		}
		return err
	}
	_, err := s.dispatchOp(ctx, idbOp{kind: idbOpSetDurable, key: key, value: value})
	return err
}

// SwapIfMatch atomically checks key against (expectVal, expectExists) inside a
// single durable readwrite transaction and writes newVal only if unchanged.
// Returns (actual, actualExists, ErrConflict) when modified concurrently.
func (s *IndexedDBStore) SwapIfMatch(ctx context.Context, key, expectVal string, expectExists bool, newVal string) (string, bool, error) {
	if s == nil {
		return "", false, ErrNoBackend
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := s.AwaitReady(ctx); err != nil {
		return "", false, err
	}
	s.mu.RLock()
	unavail := s.unavail
	fb := s.fallback
	openErr := s.openErr
	s.mu.RUnlock()
	if unavail {
		if fb == nil {
			if openErr != nil {
				return "", false, openErr
			}
			return "", false, ErrStorageUnavailable
		}
		return s.swapOnFallback(ctx, key, expectVal, expectExists, newVal)
	}
	res, err := s.dispatchOp(ctx, idbOp{
		kind:         idbOpSwapIfMatch,
		key:          key,
		value:        newVal,
		expectVal:    expectVal,
		expectExists: expectExists,
	})
	return res.value, res.exists, err
}

func (s *IndexedDBStore) swapOnFallback(ctx context.Context, key, expectVal string, expectExists bool, newVal string) (string, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fb := s.fallback
	if fb == nil {
		return "", false, ErrStorageUnavailable
	}
	if cas, ok := fb.(CASBackend); ok {
		actual, actualExists, err := cas.SwapIfMatch(ctx, key, expectVal, expectExists, newVal)
		if err == nil {
			s.cache[key] = newVal
		} else if actualExists {
			s.cache[key] = actual
		} else {
			delete(s.cache, key)
		}
		return actual, actualExists, err
	}
	var cur string
	var exists bool
	var err error
	if r, ok := fb.(Reader); ok {
		cur, exists, err = r.Read(key)
		if err != nil {
			return "", false, err
		}
	} else {
		cur, exists = fb.Get(key)
	}
	if exists != expectExists || (expectExists && cur != expectVal) {
		if exists {
			s.cache[key] = cur
		} else {
			delete(s.cache, key)
		}
		return cur, exists, ErrConflict
	}
	if err := fb.Set(key, newVal); err != nil {
		return cur, exists, err
	}
	s.cache[key] = newVal
	return newVal, true, nil
}

// Refresh re-hydrates s.cache from durable IndexedDB so writes from another tab
// become visible to synchronous Get/Read calls.
func (s *IndexedDBStore) Refresh(ctx context.Context) error {
	if s == nil {
		return ErrNoBackend
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := s.AwaitReady(ctx); err != nil {
		return err
	}
	s.mu.RLock()
	unavail := s.unavail
	fb := s.fallback
	openErr := s.openErr
	s.mu.RUnlock()
	if unavail {
		if fb == nil {
			if openErr != nil {
				return openErr
			}
			return ErrStorageUnavailable
		}
		if lister, ok := fb.(KeyLister); ok {
			keys, err := lister.Keys("", 4096)
			if err != nil {
				return err
			}
			s.mu.Lock()
			s.cache = make(map[string]string, len(keys))
			for _, k := range keys {
				if v, ok := fb.Get(k); ok {
					s.cache[k] = v
				}
			}
			s.mu.Unlock()
		}
		return nil
	}
	_, err := s.dispatchOp(ctx, idbOp{kind: idbOpRefresh})
	return err
}

// Flush waits for initial open and all queued write/delete transactions to settle.
// Returns the first asynchronous write error since the last Flush, if any.
func (s *IndexedDBStore) Flush(ctx context.Context) error {
	if s == nil {
		return ErrNoBackend
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := s.AwaitReady(ctx); err != nil {
		return err
	}
	s.mu.RLock()
	unavail := s.unavail
	fb := s.fallback
	closed := s.closed
	s.mu.RUnlock()
	if closed {
		return errIndexedDBClosed
	}
	if unavail {
		if fl, ok := fb.(Flusher); ok {
			return fl.Flush(ctx)
		}
		return nil
	}
	done := make(chan error, 1)
	if err := s.enqueue(idbOp{kind: idbOpFlush, done: done}); err != nil {
		return err
	}
	select {
	case err := <-done:
		return err
	case <-s.loopDone:
		return s.LastError()
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close flushes pending work and shuts down the background writer.
func (s *IndexedDBStore) Close() error {
	if s == nil {
		return nil
	}
	s.closeMu.Lock()
	defer s.closeMu.Unlock()

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.mu.Unlock()

	close(s.closeCh)
	<-s.loopDone
	return nil
}

// Migrate copies keys absent from s out of src (such as storage.Local()),
// flushes s to durable storage, and optionally removes migrated keys from src
// only after Flush succeeds. Returns the number of keys migrated.
func (s *IndexedDBStore) Migrate(ctx context.Context, src Backend, keys []string, deleteSource bool) (int, error) {
	if s == nil || src == nil || len(keys) == 0 {
		return 0, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := s.AwaitReady(ctx); err != nil {
		return 0, err
	}
	var migrated []struct {
		key string
		val string
	}
	for _, key := range keys {
		if _, exists, rerr := s.ReadFresh(ctx, key); rerr != nil {
			return len(migrated), rerr
		} else if exists {
			continue
		}
		val, ok := src.Get(key)
		if !ok {
			continue
		}
		if err := s.SetDurable(ctx, key, val); err != nil {
			return len(migrated), err
		}
		migrated = append(migrated, struct {
			key string
			val string
		}{key: key, val: val})
	}
	if len(migrated) == 0 {
		return 0, nil
	}
	if err := s.Flush(ctx); err != nil {
		return len(migrated), err
	}
	if deleteSource {
		for _, item := range migrated {
			got, ok, err := s.ReadFresh(ctx, item.key)
			if err != nil {
				return len(migrated), err
			}
			if !ok || got != item.val {
				return len(migrated), ErrConflict
			}
			if err := src.Delete(item.key); err != nil {
				return len(migrated), err
			}
		}
	}
	return len(migrated), nil
}

// MigratePrefix enumerates keys with prefix from src (at most limit), migrates
// missing keys into s, flushes s, and optionally deletes source entries only
// once durable flush succeeds.
func (s *IndexedDBStore) MigratePrefix(ctx context.Context, src KeyLister, prefix string, limit int, deleteSource bool) (int, error) {
	if s == nil || src == nil {
		return 0, nil
	}
	keys, err := src.Keys(prefix, limit)
	if err != nil {
		return 0, err
	}
	return s.Migrate(ctx, src, keys, deleteSource)
}

var (
	_ Backend       = (*IndexedDBStore)(nil)
	_ Reader        = (*IndexedDBStore)(nil)
	_ KeyLister     = (*IndexedDBStore)(nil)
	_ FreshReader   = (*IndexedDBStore)(nil)
	_ DurableSetter = (*IndexedDBStore)(nil)
	_ CASBackend    = (*IndexedDBStore)(nil)
	_ Flusher       = (*IndexedDBStore)(nil)
)
