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

// mutation is the newest cache state this store gave a key, and how many of its
// writes have not committed yet.
type mutation struct {
	present  bool
	value    string
	inflight int
	seq      uint64 // mutSeq at the last begin or end of a write to the key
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
	// replayErr is the first error from replaying pre-hydration writes into the
	// fallback; the next Flush or Close reports it once.
	replayErr error
	// closeErr is the writer's last flush result, set before loopDone closes.
	closeErr error
	// muts is the per-key table of this store's own mutations that a refresh
	// snapshot may not hold yet. An entry is created when a mutation changes the
	// cache and stays until its backend commit completed and no refresh that began
	// before that completion is still running. Refresh publication merges it over
	// the snapshot. All of it is guarded by mu.
	muts      map[string]*mutation
	mutSeq    uint64
	refreshes map[uint64]uint64 // running refresh token -> mutSeq at its start
	refreshID uint64
	// refreshMu serializes refreshes that read the fallback on the caller's goroutine.
	refreshMu sync.Mutex

	readyCh  chan struct{}
	closeCh  chan struct{}
	loopDone chan struct{}
	opCh     chan idbOp
	closeMu  sync.Mutex
	// submitSem (token channel, not a Mutex, so acquisition can observe a
	// caller's context) serializes cache publication with queue admission
	// and coordinates submission with Close: whoever holds the token has
	// its publishes and its enqueue ordered as one step, and Close cannot
	// set closed until every admitted operation is in the queue.
	submitSem chan struct{}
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
		muts:      make(map[string]*mutation),
		refreshes: make(map[uint64]uint64),
		readyCh:   make(chan struct{}),
		closeCh:   make(chan struct{}),
		loopDone:  make(chan struct{}),
		opCh:      make(chan idbOp, 256),
		submitSem: make(chan struct{}, 1),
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
	// Hold the submission token across cache publication and queue
	// admission so the writer receives operations in the order they became
	// visible in the cache, and Close cannot interleave between the two.
	if err := s.acquireSubmit(context.Background()); err != nil {
		return err
	}
	defer s.releaseSubmit()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errIndexedDBClosed
	}
	if s.unavail && s.fallback != nil {
		defer s.mu.Unlock()
		return s.writeFallbackLocked(key, value, true)
	}
	s.cache[key] = value
	if !s.hydrated {
		s.dirty[key] = struct{}{}
	}
	s.beginMutationLocked(key, true, value)
	unavail := s.unavail
	openErr := s.openErr
	s.mu.Unlock()

	if unavail {
		s.endMutation(key, true)
		if openErr != nil {
			return openErr
		}
		return ErrStorageUnavailable
	}
	if err := s.enqueueLocked(context.Background(), idbOp{kind: idbOpSet, key: key, value: value}); err != nil {
		s.endMutation(key, true)
		return err
	}
	return nil
}

// Delete implements Backend.
func (s *IndexedDBStore) Delete(key string) error {
	if s == nil {
		return ErrNoBackend
	}
	if err := s.acquireSubmit(context.Background()); err != nil {
		return err
	}
	defer s.releaseSubmit()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errIndexedDBClosed
	}
	if s.unavail && s.fallback != nil {
		defer s.mu.Unlock()
		return s.writeFallbackLocked(key, "", false)
	}
	delete(s.cache, key)
	if !s.hydrated {
		s.dirty[key] = struct{}{}
	}
	s.beginMutationLocked(key, false, "")
	unavail := s.unavail
	openErr := s.openErr
	s.mu.Unlock()

	if unavail {
		s.endMutation(key, true)
		if openErr != nil {
			return openErr
		}
		return ErrStorageUnavailable
	}
	if err := s.enqueueLocked(context.Background(), idbOp{kind: idbOpDelete, key: key}); err != nil {
		s.endMutation(key, true)
		return err
	}
	return nil
}

// writeFallbackLocked publishes the result of a synchronous fallback write
// and marks the cache change for any in-flight refresh. The caller holds s.mu.
func (s *IndexedDBStore) writeFallbackLocked(key, value string, present bool) error {
	fb := s.fallback
	var err error
	if present {
		err = fb.Set(key, value)
	} else {
		err = fb.Delete(key)
	}
	if err != nil {
		stored, exists, readErr := readBackendKey(fb, key)
		if readErr != nil {
			return err
		}
		value, present = stored, exists
	}
	if present {
		s.cache[key] = value
	} else {
		delete(s.cache, key)
	}
	s.recordSyncMutationLocked(key, present, value)
	return err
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

// acquireSubmit takes the submission token (see submitSem), honoring ctx
// while waiting. The caller must release it with releaseSubmit.
func (s *IndexedDBStore) acquireSubmit(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case s.submitSem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *IndexedDBStore) releaseSubmit() { <-s.submitSem }

// enqueueCtx admits op to the writer queue under the submission token, so
// admission is ordered against cache publication and Close. It observes ctx
// while waiting for the token or for queue space.
func (s *IndexedDBStore) enqueueCtx(ctx context.Context, op idbOp) error {
	if err := s.acquireSubmit(ctx); err != nil {
		return err
	}
	defer s.releaseSubmit()
	return s.enqueueLocked(ctx, op)
}

// enqueueLocked admits op; the caller must hold the submission token.
func (s *IndexedDBStore) enqueueLocked(ctx context.Context, op idbOp) error {
	if ctx == nil {
		ctx = context.Background()
	}
	s.mu.RLock()
	closed := s.closed
	s.mu.RUnlock()
	if closed {
		return errIndexedDBClosed
	}
	select {
	case s.opCh <- op:
		return nil
	case <-s.closeCh:
		return errIndexedDBClosed
	case <-ctx.Done():
		return ctx.Err()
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
	if err := s.enqueueCtx(ctx, op); err != nil {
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
// IndexedDB (or Fallback when unavailable). Pending local writes keep their
// cached value until the writer finishes processing them.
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
// or transaction abort), the cache reflects the persisted state unless a newer
// local write is pending.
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
		if err := s.acquireSubmit(ctx); err != nil {
			return err
		}
		defer s.releaseSubmit()
		s.mu.RLock()
		closed := s.closed
		s.mu.RUnlock()
		if closed {
			return errIndexedDBClosed
		}
		err := setDurableOnBackend(ctx, fb, key, value)
		if err == nil {
			s.mu.Lock()
			s.cache[key] = value
			s.recordSyncMutationLocked(key, true, value)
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
		if err := s.acquireSubmit(ctx); err != nil {
			return "", false, err
		}
		defer s.releaseSubmit()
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
	if s.closed {
		return "", false, errIndexedDBClosed
	}
	fb := s.fallback
	if fb == nil {
		return "", false, ErrStorageUnavailable
	}
	if cas, ok := fb.(CASBackend); ok {
		actual, actualExists, err := cas.SwapIfMatch(ctx, key, expectVal, expectExists, newVal)
		if err == nil {
			s.cache[key] = newVal
			s.recordSyncMutationLocked(key, true, newVal)
		} else if actualExists {
			s.cache[key] = actual
		} else {
			delete(s.cache, key)
		}
		return actual, actualExists, err
	}
	// Without an atomic fallback, a read then a write would race with other tabs.
	return "", false, ErrAtomicUnsupported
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
			s.refreshMu.Lock()
			defer s.refreshMu.Unlock()
			tok := s.beginRefresh()
			keys, err := lister.Keys("", 4096)
			if err != nil {
				s.finishRefresh(tok, nil)
				return err
			}
			next := make(map[string]string, len(keys))
			for _, k := range keys {
				if v, ok := fb.Get(k); ok {
					next[k] = v
				}
			}
			s.finishRefresh(tok, next)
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
		err := s.takeReplayErr()
		if fl, ok := fb.(Flusher); ok {
			if ferr := fl.Flush(ctx); err == nil {
				err = ferr
			}
		}
		return err
	}
	done := make(chan error, 1)
	if err := s.enqueueCtx(ctx, idbOp{kind: idbOpFlush, done: done}); err != nil {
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

	// Take the submission token so every admitted operation is already in
	// the queue when the closed flag lands; the writer then drains them
	// all, and later submissions see closed and fail.
	_ = s.acquireSubmit(context.Background())
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		s.releaseSubmit()
		return nil
	}
	s.closed = true
	s.mu.Unlock()

	close(s.closeCh)
	s.releaseSubmit()
	<-s.loopDone
	if s.closeErr != nil {
		return s.closeErr
	}
	s.mu.RLock()
	unavail := s.unavail
	fb := s.fallback
	s.mu.RUnlock()
	if !unavail {
		return nil
	}
	// The fallback has no writer loop to drain: report what replay lost and what
	// the fallback itself failed to flush.
	err := s.takeReplayErr()
	if fl, ok := fb.(Flusher); ok {
		if ferr := fl.Flush(context.Background()); err == nil {
			err = ferr
		}
	}
	return err
}

// takeReplayErr returns the pending replay error and clears it.
func (s *IndexedDBStore) takeReplayErr() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := s.replayErr
	s.replayErr = nil
	return err
}

// replayDirtyLocked writes every pre-hydration write and delete into fb. A key
// whose write fails is reconciled with what fb actually holds, so the cache
// does not keep a value that a reload would not find, and the first failure is
// kept for the next Flush or Close. The caller holds s.mu.
func (s *IndexedDBStore) replayDirtyLocked(fb Backend) {
	for k := range s.dirty {
		var err error
		if v, ok := s.cache[k]; ok {
			err = fb.Set(k, v)
		} else {
			err = fb.Delete(k)
		}
		if err == nil {
			continue
		}
		if s.replayErr == nil {
			s.replayErr = err
		}
		s.lastErr = err
		if v, ok, rerr := readBackendKey(fb, k); rerr == nil {
			if ok {
				s.cache[k] = v
			} else {
				delete(s.cache, k)
			}
		}
	}
}

// setDurableOnBackend writes through a fallback and, when it buffers writes,
// waits for its Flush before reporting success.
func setDurableOnBackend(ctx context.Context, fb Backend, key, value string) error {
	if ds, ok := fb.(DurableSetter); ok {
		return ds.SetDurable(ctx, key, value)
	}
	if err := fb.Set(key, value); err != nil {
		return err
	}
	if fl, ok := fb.(Flusher); ok {
		return fl.Flush(ctx)
	}
	return nil
}

func readBackendKey(fb Backend, key string) (string, bool, error) {
	if fr, ok := fb.(FreshReader); ok {
		return fr.ReadFresh(context.Background(), key)
	}
	if r, ok := fb.(Reader); ok {
		return r.Read(key)
	}
	v, ok := fb.Get(key)
	return v, ok, nil
}

// beginMutationLocked records that a write of (present, value) to key changed the
// cache and has not committed. The caller holds s.mu.
func (s *IndexedDBStore) beginMutationLocked(key string, present bool, value string) {
	m := s.muts[key]
	if m == nil {
		m = &mutation{}
		s.muts[key] = m
	}
	s.mutSeq++
	m.present, m.value, m.seq = present, value, s.mutSeq
	m.inflight++
}

// endMutationLocked records that one write to key finished. After a failure with
// no other write pending, the entry takes whatever the cache holds now (the
// caller re-synced it from the backend). The caller holds s.mu.
func (s *IndexedDBStore) endMutationLocked(key string, failed bool) {
	m := s.muts[key]
	if m == nil {
		return
	}
	m.inflight--
	s.mutSeq++
	m.seq = s.mutSeq
	if failed && m.inflight <= 0 {
		m.value, m.present = s.cache[key]
	}
	s.pruneMutationsLocked()
}

func (s *IndexedDBStore) endMutation(key string, failed bool) {
	s.mu.Lock()
	s.endMutationLocked(key, failed)
	s.mu.Unlock()
}

// recordSyncMutationLocked notes a cache change whose backend commit already
// completed, so a refresh that read the backend earlier does not undo it.
func (s *IndexedDBStore) recordSyncMutationLocked(key string, present bool, value string) {
	s.beginMutationLocked(key, present, value)
	s.endMutationLocked(key, false)
}

// pruneMutationsLocked drops entries whose writes committed before every running
// refresh began: those refreshes read the backend after the commit.
func (s *IndexedDBStore) pruneMutationsLocked() {
	floor := s.mutSeq
	for _, began := range s.refreshes {
		if began < floor {
			floor = began
		}
	}
	for k, m := range s.muts {
		if m.inflight <= 0 && m.seq <= floor {
			delete(s.muts, k)
		}
	}
}

// pendingFor reports how many writes to key have not committed.
func (s *IndexedDBStore) pendingForLocked(key string) int {
	if m := s.muts[key]; m != nil {
		return m.inflight
	}
	return 0
}

// applySyncedKey updates the cache from the backend while preserving newer
// queued writes. self counts the pending write this call is settling, if any.
func (s *IndexedDBStore) applySyncedKey(key, val string, exists bool, self int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pendingForLocked(key) > self {
		return
	}
	if exists {
		s.cache[key] = val
	} else {
		delete(s.cache, key)
	}
}

// settleQueuedWrite finishes one queued Set or Delete after the backend answered.
func (s *IndexedDBStore) settleQueuedWrite(key string, err error, resync func()) {
	if err != nil && resync != nil {
		resync()
	}
	s.endMutation(key, err != nil)
}

// beginRefresh starts a refresh and returns its token. Every mutation made, or
// still uncommitted, when the refresh publishes is merged over its snapshot.
func (s *IndexedDBStore) beginRefresh() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refreshID++
	s.refreshes[s.refreshID] = s.mutSeq
	return s.refreshID
}

// finishRefresh publishes next as the cache with this store's newer mutations
// merged over it. A nil next only ends the refresh.
func (s *IndexedDBStore) finishRefresh(tok uint64, next map[string]string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	began := s.refreshes[tok]
	if next != nil {
		for k, m := range s.muts {
			if m.inflight <= 0 && m.seq <= began {
				continue
			}
			if m.present {
				next[k] = m.value
			} else {
				delete(next, k)
			}
		}
		s.cache = next
	}
	delete(s.refreshes, tok)
	s.pruneMutationsLocked()
}

// Migrate copies keys absent from s out of src (such as storage.Local()),
// flushes s to durable storage, and optionally removes migrated keys from src
// only after Flush succeeds. Returns the number of keys migrated.
//
// Each key is inserted into s only while it is absent, as one atomic step, so a
// value written there during the migration is never overwritten (a destination
// that cannot compare and write atomically returns ErrAtomicUnsupported). A
// source key is deleted only while it still holds the copied value, through
// ConditionalDeleter; a key that changed is kept and reported as ErrConflict
// after the other keys are handled. A src that is not a ConditionalDeleter is
// never deleted from.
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
		val, ok := src.Get(key)
		if !ok {
			continue
		}
		// Insert only while the destination key is still absent, as one atomic
		// step. A value another tab wrote after any earlier check is kept.
		_, _, err := s.SwapIfMatch(ctx, key, "", false, val)
		if errors.Is(err, ErrConflict) {
			continue
		}
		if err != nil {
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
		cd, canDelete := src.(ConditionalDeleter)
		var firstErr error
		for _, item := range migrated {
			got, ok, err := s.ReadFresh(ctx, item.key)
			if err != nil {
				return len(migrated), err
			}
			if !ok || got != item.val {
				return len(migrated), ErrConflict
			}
			// A source that cannot delete conditionally keeps its copy: the
			// value may have changed after it was read.
			if !canDelete {
				continue
			}
			// Delete only while the source still holds the value that was copied.
			if err := cd.DeleteIfMatch(ctx, item.key, item.val); err != nil && !errors.Is(err, ErrConflict) {
				return len(migrated), err
			} else if err != nil && firstErr == nil {
				firstErr = err
			}
		}
		if firstErr != nil {
			return len(migrated), firstErr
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
