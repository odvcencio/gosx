//go:build js && wasm

package storage

import (
	"errors"
	"fmt"
	"sync"
	"syscall/js"
)

func getIndexedDBFactory() (js.Value, error) {
	var out js.Value
	var panicErr error
	func() {
		defer func() {
			if r := recover(); r != nil {
				panicErr = fmt.Errorf("storage: indexedDB unavailable: %v", r)
			}
		}()
		reflectObj := js.Global().Get("Reflect")
		if reflectObj.IsUndefined() || reflectObj.IsNull() {
			return
		}
		out = reflectObj.Call("get", js.Global(), "indexedDB")
	}()
	if panicErr != nil {
		return js.Undefined(), panicErr
	}
	if out.IsUndefined() || out.IsNull() {
		return js.Undefined(), ErrStorageUnavailable
	}
	return out, nil
}

func (s *IndexedDBStore) markUnavailable(err error) {
	if err == nil {
		err = ErrStorageUnavailable
	}
	s.mu.Lock()
	s.unavail = true
	s.openErr = err
	s.hydrated = true
	fb := s.fallback
	if fb != nil {
		if lister, ok := fb.(KeyLister); ok {
			if keys, kerr := lister.Keys("", 4096); kerr == nil {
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
	s.dirty = make(map[string]struct{})
	s.mu.Unlock()
	close(s.readyCh)
}

func (s *IndexedDBStore) start() {
	defer close(s.loopDone)

	factory, err := getIndexedDBFactory()
	if err != nil {
		s.markUnavailable(err)
		return
	}

	db, err := s.openDB(factory)
	if err != nil {
		s.markUnavailable(err)
		return
	}
	defer func() {
		defer func() { _ = recover() }()
		if !db.IsUndefined() && !db.IsNull() {
			db.Call("close")
		}
	}()

	entries, err := s.hydrateFromDB(db)
	if err != nil {
		s.markUnavailable(err)
		return
	}

	s.mu.Lock()
	for k, v := range entries {
		if _, dirty := s.dirty[k]; !dirty {
			s.cache[k] = v
		}
	}
	pendingDirty := make(map[string]struct{}, len(s.dirty))
	for k := range s.dirty {
		pendingDirty[k] = struct{}{}
	}
	s.hydrated = true
	s.dirty = make(map[string]struct{})
	s.mu.Unlock()
	close(s.readyCh)

	var flushErr error
	// Persist any writes or deletes performed before initial hydration completed.
	for k := range pendingDirty {
		s.mu.RLock()
		v, ok := s.cache[k]
		s.mu.RUnlock()
		var op idbOp
		if ok {
			op = idbOp{kind: idbOpSet, key: k, value: v}
		} else {
			op = idbOp{kind: idbOpDelete, key: k}
		}
		if werr := s.applyIDBOp(db, op); werr != nil {
			if flushErr == nil {
				flushErr = werr
			}
			s.setLastError(werr)
			s.syncKeyFromDB(db, k)
		}
	}

	for {
		select {
		case op := <-s.opCh:
			s.handleOp(db, op, &flushErr)
		case <-s.closeCh:
			for {
				select {
				case op := <-s.opCh:
					s.handleOp(db, op, &flushErr)
				default:
					return
				}
			}
		}
	}
}

func (s *IndexedDBStore) setLastError(err error) {
	s.mu.Lock()
	s.lastErr = err
	s.mu.Unlock()
}

func (s *IndexedDBStore) syncKeyFromDB(db js.Value, key string) {
	val, exists, err := s.readKeyFromDB(db, key)
	if err != nil {
		return
	}
	s.mu.Lock()
	if exists {
		s.cache[key] = val
	} else {
		delete(s.cache, key)
	}
	s.mu.Unlock()
}

func (s *IndexedDBStore) handleOp(db js.Value, op idbOp, flushErr *error) {
	switch op.kind {
	case idbOpFlush:
		err := *flushErr
		*flushErr = nil
		if err == nil {
			err = s.LastError()
		}
		if op.done != nil {
			op.done <- err
		}
	case idbOpReadFresh:
		val, exists, err := s.readKeyFromDB(db, op.key)
		if err == nil {
			s.mu.Lock()
			if exists {
				s.cache[op.key] = val
			} else {
				delete(s.cache, op.key)
			}
			s.mu.Unlock()
		}
		if op.resCh != nil {
			op.resCh <- idbOpResult{value: val, exists: exists, err: err}
		}
	case idbOpSetDurable:
		err := s.setDurableInDB(db, op.key, op.value)
		if err != nil {
			s.setLastError(err)
			s.syncKeyFromDB(db, op.key)
		} else {
			s.setLastError(nil)
			s.mu.Lock()
			s.cache[op.key] = op.value
			s.mu.Unlock()
		}
		if op.resCh != nil {
			op.resCh <- idbOpResult{value: op.value, exists: err == nil, err: err}
		}
	case idbOpSwapIfMatch:
		val, exists, err := s.swapKeyInDB(db, op.key, op.expectVal, op.expectExists, op.value)
		if err == nil {
			s.setLastError(nil)
			s.mu.Lock()
			s.cache[op.key] = op.value
			s.mu.Unlock()
		} else if errors.Is(err, ErrConflict) {
			s.mu.Lock()
			if exists {
				s.cache[op.key] = val
			} else {
				delete(s.cache, op.key)
			}
			s.mu.Unlock()
		} else {
			s.setLastError(err)
			s.syncKeyFromDB(db, op.key)
		}
		if op.resCh != nil {
			op.resCh <- idbOpResult{value: val, exists: exists, err: err}
		}
	case idbOpRefresh:
		entries, err := s.hydrateFromDB(db)
		if err == nil {
			s.mu.Lock()
			s.cache = entries
			s.mu.Unlock()
		}
		if op.resCh != nil {
			op.resCh <- idbOpResult{err: err}
		}
	default:
		err := s.applyIDBOp(db, op)
		s.setLastError(err)
		if err != nil {
			if *flushErr == nil {
				*flushErr = err
			}
			s.syncKeyFromDB(db, op.key)
		}
		if op.done != nil {
			op.done <- err
		}
	}
}

func (s *IndexedDBStore) openDB(factory js.Value) (db js.Value, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("storage: indexedDB open: %v", r)
		}
	}()

	req := factory.Call("open", s.dbName, 1)
	done := make(chan error, 1)
	var opened js.Value
	var once sync.Once

	onUpgrade := js.FuncOf(func(_ js.Value, args []js.Value) any {
		defer func() { _ = recover() }()
		target := req.Get("result")
		if len(args) > 0 && !args[0].IsUndefined() {
			t := args[0].Get("target")
			if !t.IsUndefined() && !t.IsNull() {
				target = t.Get("result")
			}
		}
		if !target.IsUndefined() && !target.IsNull() {
			names := target.Get("objectStoreNames")
			if names.IsUndefined() || !names.Call("contains", s.storeName).Bool() {
				target.Call("createObjectStore", s.storeName, map[string]any{"keyPath": "key"})
			}
		}
		return nil
	})
	defer onUpgrade.Release()

	onSuccess := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() {
			opened = req.Get("result")
			done <- nil
		})
		return nil
	})
	defer onSuccess.Release()

	onError := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() {
			done <- jsError(req.Get("error"), "open failed")
		})
		return nil
	})
	defer onError.Release()

	onBlocked := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() {
			done <- errors.New("storage: indexedDB open blocked")
		})
		return nil
	})
	defer onBlocked.Release()

	req.Set("onupgradeneeded", onUpgrade)
	req.Set("onsuccess", onSuccess)
	req.Set("onerror", onError)
	req.Set("onblocked", onBlocked)

	if oerr := <-done; oerr != nil {
		return js.Undefined(), oerr
	}
	if opened.IsUndefined() || opened.IsNull() {
		return js.Undefined(), ErrStorageUnavailable
	}
	return opened, nil
}

func (s *IndexedDBStore) hydrateFromDB(db js.Value) (entries map[string]string, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("storage: indexedDB hydrate: %v", r)
		}
	}()

	entries = make(map[string]string)
	tx := db.Call("transaction", s.storeName, "readonly")
	store := tx.Call("objectStore", s.storeName)
	req := store.Call("openCursor")
	done := make(chan error, 1)
	var once sync.Once

	var onSuccess js.Func
	onSuccess = js.FuncOf(func(_ js.Value, args []js.Value) any {
		cursor := req.Get("result")
		if len(args) > 0 && !args[0].IsUndefined() {
			t := args[0].Get("target")
			if !t.IsUndefined() && !t.IsNull() {
				cursor = t.Get("result")
			}
		}
		if cursor.IsNull() || cursor.IsUndefined() {
			once.Do(func() { done <- nil })
			return nil
		}
		val := cursor.Get("value")
		if !val.IsNull() && !val.IsUndefined() {
			k := val.Get("key")
			v := val.Get("value")
			if k.Type() == js.TypeString && v.Type() == js.TypeString {
				entries[k.String()] = v.String()
			}
		}
		cursor.Call("continue")
		return nil
	})
	defer onSuccess.Release()

	onError := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() { done <- jsError(req.Get("error"), "cursor failed") })
		return nil
	})
	defer onError.Release()

	req.Set("onsuccess", onSuccess)
	req.Set("onerror", onError)

	if herr := <-done; herr != nil {
		return nil, herr
	}
	return entries, nil
}

func (s *IndexedDBStore) applyIDBOp(db js.Value, op idbOp) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("storage: indexedDB write: %v", r)
		}
	}()

	tx := db.Call("transaction", s.storeName, "readwrite")
	store := tx.Call("objectStore", s.storeName)
	switch op.kind {
	case idbOpSet:
		store.Call("put", map[string]any{"key": op.key, "value": op.value})
	case idbOpDelete:
		store.Call("delete", op.key)
	default:
		return nil
	}

	done := make(chan error, 1)
	var once sync.Once
	onComplete := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() { done <- nil })
		return nil
	})
	defer onComplete.Release()

	onError := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() { done <- jsError(tx.Get("error"), "transaction failed") })
		return nil
	})
	defer onError.Release()

	onAbort := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() { done <- jsError(tx.Get("error"), "transaction aborted") })
		return nil
	})
	defer onAbort.Release()

	tx.Set("oncomplete", onComplete)
	tx.Set("onerror", onError)
	tx.Set("onabort", onAbort)

	return <-done
}

func (s *IndexedDBStore) readKeyFromDB(db js.Value, key string) (val string, exists bool, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("storage: indexedDB get: %v", r)
		}
	}()

	tx := db.Call("transaction", s.storeName, "readonly")
	store := tx.Call("objectStore", s.storeName)
	if store.Get("get").Type() != js.TypeFunction {
		entries, herr := s.hydrateFromDB(db)
		if herr != nil {
			return "", false, herr
		}
		v, ok := entries[key]
		return v, ok, nil
	}
	req := store.Call("get", key)
	done := make(chan error, 1)
	var once sync.Once
	var row js.Value

	onSuccess := js.FuncOf(func(_ js.Value, args []js.Value) any {
		once.Do(func() {
			row = req.Get("result")
			if len(args) > 0 && !args[0].IsUndefined() {
				t := args[0].Get("target")
				if !t.IsUndefined() && !t.IsNull() {
					row = t.Get("result")
				}
			}
			done <- nil
		})
		return nil
	})
	defer onSuccess.Release()

	onError := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() { done <- jsError(req.Get("error"), "get failed") })
		return nil
	})
	defer onError.Release()

	req.Set("onsuccess", onSuccess)
	req.Set("onerror", onError)

	if gerr := <-done; gerr != nil {
		return "", false, gerr
	}
	if row.IsUndefined() || row.IsNull() {
		return "", false, nil
	}
	v := row.Get("value")
	if v.Type() != js.TypeString {
		return "", false, nil
	}
	return v.String(), true, nil
}

func (s *IndexedDBStore) setDurableInDB(db js.Value, key, value string) error {
	if err := s.applyIDBOp(db, idbOp{kind: idbOpSet, key: key, value: value}); err != nil {
		return err
	}
	got, ok, err := s.readKeyFromDB(db, key)
	if err != nil {
		return err
	}
	if !ok || got != value {
		return errors.New("storage: indexedDB: durable write verification failed")
	}
	return nil
}

func (s *IndexedDBStore) swapKeyInDB(db js.Value, key, expectVal string, expectExists bool, newVal string) (actual string, actualExists bool, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("storage: indexedDB swap: %v", r)
		}
	}()

	tx := db.Call("transaction", s.storeName, "readwrite")
	store := tx.Call("objectStore", s.storeName)
	if store.Get("get").Type() != js.TypeFunction {
		cur, exists, rerr := s.readKeyFromDB(db, key)
		if rerr != nil {
			return "", false, rerr
		}
		if exists != expectExists || (expectExists && cur != expectVal) {
			return cur, exists, ErrConflict
		}
		if werr := s.setDurableInDB(db, key, newVal); werr != nil {
			return cur, exists, werr
		}
		return newVal, true, nil
	}

	req := store.Call("get", key)
	done := make(chan error, 1)
	var once sync.Once
	var curVal string
	var curExists bool
	var conflicted bool

	onPutError := js.FuncOf(func(_ js.Value, args []js.Value) any {
		var errVal js.Value
		if len(args) > 0 && !args[0].IsUndefined() {
			t := args[0].Get("target")
			if !t.IsUndefined() && !t.IsNull() {
				errVal = t.Get("error")
			}
		}
		once.Do(func() { done <- jsError(errVal, "put failed") })
		return nil
	})

	onGetSuccess := js.FuncOf(func(_ js.Value, args []js.Value) any {
		row := req.Get("result")
		if len(args) > 0 && !args[0].IsUndefined() {
			t := args[0].Get("target")
			if !t.IsUndefined() && !t.IsNull() {
				row = t.Get("result")
			}
		}
		if !row.IsUndefined() && !row.IsNull() {
			v := row.Get("value")
			if v.Type() == js.TypeString {
				curVal = v.String()
				curExists = true
			}
		}
		if curExists != expectExists || (expectExists && curVal != expectVal) {
			conflicted = true
			if tx.Get("abort").Type() == js.TypeFunction {
				func() {
					defer func() { _ = recover() }()
					tx.Call("abort")
				}()
			}
			once.Do(func() { done <- ErrConflict })
			return nil
		}
		func() {
			defer func() {
				if r := recover(); r != nil {
					once.Do(func() { done <- fmt.Errorf("storage: indexedDB put: %v", r) })
				}
			}()
			putReq := store.Call("put", map[string]any{"key": key, "value": newVal})
			if !putReq.IsUndefined() && !putReq.IsNull() && putReq.Type() == js.TypeObject {
				putReq.Set("onerror", onPutError)
			}
		}()
		return nil
	})
	defer onGetSuccess.Release()

	onGetError := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() { done <- jsError(req.Get("error"), "get failed") })
		return nil
	})
	defer onGetError.Release()

	onComplete := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() {
			if conflicted {
				done <- ErrConflict
				return
			}
			done <- nil
		})
		return nil
	})
	defer onComplete.Release()

	onError := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() { done <- jsError(tx.Get("error"), "transaction failed") })
		return nil
	})
	defer onError.Release()

	onAbort := js.FuncOf(func(_ js.Value, _ []js.Value) any {
		once.Do(func() {
			if conflicted {
				done <- ErrConflict
				return
			}
			done <- jsError(tx.Get("error"), "transaction aborted")
		})
		return nil
	})
	defer onAbort.Release()

	defer func() {
		tx.Set("oncomplete", js.Null())
		tx.Set("onerror", js.Null())
		tx.Set("onabort", js.Null())
		req.Set("onsuccess", js.Null())
		req.Set("onerror", js.Null())
		onAbort.Release()
		onError.Release()
		onComplete.Release()
		onGetError.Release()
		onGetSuccess.Release()
		onPutError.Release()
	}()

	req.Set("onsuccess", onGetSuccess)
	req.Set("onerror", onGetError)
	tx.Set("oncomplete", onComplete)
	tx.Set("onerror", onError)
	tx.Set("onabort", onAbort)

	if err := <-done; err != nil {
		if conflicted || errors.Is(err, ErrConflict) {
			return curVal, curExists, ErrConflict
		}
		return "", false, err
	}
	got, ok, verr := s.readKeyFromDB(db, key)
	if verr != nil {
		return "", false, verr
	}
	if !ok || got != newVal {
		return got, ok, errors.New("storage: indexedDB: durable swap verification failed")
	}
	return newVal, true, nil
}

func jsError(v js.Value, fallback string) error {
	if !v.IsUndefined() && !v.IsNull() {
		msg := v.Get("message")
		if msg.Type() == js.TypeString && msg.String() != "" {
			return fmt.Errorf("storage: indexedDB: %s", msg.String())
		}
	}
	return fmt.Errorf("storage: indexedDB: %s", fallback)
}
