//go:build !js || !wasm

package storage

import "context"

func (s *IndexedDBStore) start() {
	defer close(s.loopDone)
	s.mu.Lock()
	fb := s.fallback
	if fb != nil {
		if lister, ok := fb.(KeyLister); ok {
			if keys, err := lister.Keys("", 4096); err == nil {
				for _, k := range keys {
					if _, dirty := s.dirty[k]; dirty {
						continue
					}
					if v, ok := fb.Get(k); ok {
						s.cache[k] = v
					}
				}
			}
		}
		for k := range s.dirty {
			if v, ok := s.cache[k]; ok {
				_ = fb.Set(k, v)
			} else {
				_ = fb.Delete(k)
			}
		}
	}
	s.hydrated = true
	s.dirty = make(map[string]struct{})
	s.mu.Unlock()
	close(s.readyCh)

	var flushErr error
	handle := func(op idbOp) {
		switch op.kind {
		case idbOpSet:
			var err error
			if fb != nil {
				err = fb.Set(op.key, op.value)
				if err != nil {
					s.syncNativeKeyFromFallback(fb, op.key)
					if flushErr == nil {
						flushErr = err
					}
					s.mu.Lock()
					s.lastErr = err
					s.mu.Unlock()
				}
			}
			if op.done != nil {
				op.done <- err
			}
		case idbOpDelete:
			var err error
			if fb != nil {
				err = fb.Delete(op.key)
				if err != nil {
					s.syncNativeKeyFromFallback(fb, op.key)
					if flushErr == nil {
						flushErr = err
					}
					s.mu.Lock()
					s.lastErr = err
					s.mu.Unlock()
				}
			}
			if op.done != nil {
				op.done <- err
			}
		case idbOpFlush:
			err := flushErr
			flushErr = nil
			if err == nil && fb != nil {
				if fl, ok := fb.(Flusher); ok {
					err = fl.Flush(context.Background())
				}
			}
			if op.done != nil {
				op.done <- err
			}
		case idbOpReadFresh:
			val, exists, err := s.nativeReadFresh(fb, op.key)
			if op.resCh != nil {
				op.resCh <- idbOpResult{value: val, exists: exists, err: err}
			}
		case idbOpSetDurable:
			err := s.nativeSetDurable(fb, op.key, op.value)
			if op.resCh != nil {
				op.resCh <- idbOpResult{value: op.value, exists: err == nil, err: err}
			}
		case idbOpSwapIfMatch:
			val, exists, err := s.nativeSwapIfMatch(fb, op)
			if op.resCh != nil {
				op.resCh <- idbOpResult{value: val, exists: exists, err: err}
			}
		case idbOpRefresh:
			err := s.nativeRefresh(fb)
			if op.resCh != nil {
				op.resCh <- idbOpResult{err: err}
			}
		}
	}

	for {
		select {
		case op := <-s.opCh:
			handle(op)
		case <-s.closeCh:
			for {
				select {
				case op := <-s.opCh:
					handle(op)
				default:
					return
				}
			}
		}
	}
}

func (s *IndexedDBStore) syncNativeKeyFromFallback(fb Backend, key string) {
	if fb == nil {
		return
	}
	v, ok, err := readBackendKey(fb, key)
	if err != nil {
		return
	}
	s.mu.Lock()
	if ok {
		s.cache[key] = v
	} else {
		delete(s.cache, key)
	}
	s.mu.Unlock()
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

func (s *IndexedDBStore) nativeReadFresh(fb Backend, key string) (string, bool, error) {
	if fb != nil {
		v, ok, err := readBackendKey(fb, key)
		if err != nil {
			return "", false, err
		}
		s.mu.Lock()
		if ok {
			s.cache[key] = v
		} else {
			delete(s.cache, key)
		}
		s.mu.Unlock()
		return v, ok, nil
	}
	s.mu.RLock()
	v, ok := s.cache[key]
	s.mu.RUnlock()
	return v, ok, nil
}

func (s *IndexedDBStore) nativeSetDurable(fb Backend, key, value string) error {
	if fb != nil {
		var err error
		if ds, ok := fb.(DurableSetter); ok {
			err = ds.SetDurable(context.Background(), key, value)
		} else {
			err = fb.Set(key, value)
		}
		if err != nil {
			s.syncNativeKeyFromFallback(fb, key)
			s.mu.Lock()
			s.lastErr = err
			s.mu.Unlock()
			return err
		}
	}
	s.mu.Lock()
	s.cache[key] = value
	s.mu.Unlock()
	return nil
}

func (s *IndexedDBStore) nativeSwapIfMatch(fb Backend, op idbOp) (string, bool, error) {
	if fb != nil {
		if cas, ok := fb.(CASBackend); ok {
			actual, exists, err := cas.SwapIfMatch(context.Background(), op.key, op.expectVal, op.expectExists, op.value)
			s.mu.Lock()
			if err == nil {
				s.cache[op.key] = op.value
			} else if exists {
				s.cache[op.key] = actual
			} else if err == ErrConflict {
				delete(s.cache, op.key)
			}
			s.mu.Unlock()
			return actual, exists, err
		}
		cur, exists, err := readBackendKey(fb, op.key)
		if err != nil {
			return "", false, err
		}
		if exists != op.expectExists || (op.expectExists && cur != op.expectVal) {
			s.mu.Lock()
			if exists {
				s.cache[op.key] = cur
			} else {
				delete(s.cache, op.key)
			}
			s.mu.Unlock()
			return cur, exists, ErrConflict
		}
		if err := fb.Set(op.key, op.value); err != nil {
			s.syncNativeKeyFromFallback(fb, op.key)
			return cur, exists, err
		}
		s.mu.Lock()
		s.cache[op.key] = op.value
		s.mu.Unlock()
		return op.value, true, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, exists := s.cache[op.key]
	if exists != op.expectExists || (op.expectExists && cur != op.expectVal) {
		return cur, exists, ErrConflict
	}
	s.cache[op.key] = op.value
	return op.value, true, nil
}

func (s *IndexedDBStore) nativeRefresh(fb Backend) error {
	if fb == nil {
		return nil
	}
	lister, ok := fb.(KeyLister)
	if !ok {
		return nil
	}
	keys, err := lister.Keys("", 4096)
	if err != nil {
		return err
	}
	next := make(map[string]string, len(keys))
	for _, k := range keys {
		if v, exists := fb.Get(k); exists {
			next[k] = v
		}
	}
	s.mu.Lock()
	s.cache = next
	s.mu.Unlock()
	return nil
}
