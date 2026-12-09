//go:build js && wasm

package storage

import (
	"context"
	"errors"
	"syscall/js"
	"testing"
	"time"
)

func TestIndexedDBJSStoreOpenHydrateWriteFlushAndFallback(t *testing.T) {
	ctx := context.Background()

	// 1. Missing/blocked indexedDB falls back cleanly without panicking.
	withStorageProperty(t, "indexedDB", map[string]any{"value": js.Undefined(), "writable": true})
	fb := NewMemoryBackend()
	_ = fb.Set("legacy.k", "from-fb")
	fallbackStore, err := OpenIndexedDB(ctx, "test-blocked", IndexedDBOptions{Fallback: fb})
	if err != nil {
		t.Fatalf("expected clean fallback open, got %v", err)
	}
	if fallbackStore.Available() {
		t.Fatal("expected Available=false when indexedDB is missing")
	}
	if v, ok := fallbackStore.Get("legacy.k"); !ok || v != "from-fb" {
		t.Fatalf("fallback Get = (%q, %v)", v, ok)
	}
	if err := fallbackStore.Set("legacy.new", "ok"); err != nil {
		t.Fatalf("fallback Set failed: %v", err)
	}
	_ = fallbackStore.Close()

	// Without fallback, missing indexedDB returns ErrStorageUnavailable.
	noFB, err := OpenIndexedDB(ctx, "test-no-fb")
	if !errors.Is(err, ErrStorageUnavailable) {
		t.Fatalf("expected ErrStorageUnavailable, got %v", err)
	}
	_ = noFB.Close()

	// 2. Mock IndexedDB factory exercising open -> upgrade -> cursor hydration -> write -> delete -> flush -> reopen.
	mockJS := `
		(function() {
			const stores = new Map();
			let pauseGet, resumeGet;
			function fire(obj, prop, ev) {
				setTimeout(() => { if (typeof obj[prop] === "function") obj[prop](ev); }, 0);
			}
			function makeDB(name) {
				let rec = stores.get(name);
				if (!rec) { rec = { map: new Map(), created: false }; stores.set(name, rec); }
				return {
					objectStoreNames: { contains: (s) => rec.created && s === "kv" },
					createObjectStore: () => { rec.created = true; },
					close: () => {},
					transaction: (s, mode) => {
						const tx = { aborted: false, oncomplete: null, onerror: null, onabort: null, error: null, abort: function() { tx.aborted = true; tx.error = new Error("Transaction aborted"); fire(tx, "onabort", { target: tx }); } };
						let txFailed = false;
						tx.objectStore = () => ({
							openCursor: () => {
								const req = { result: null, onsuccess: null, onerror: null, error: null };
								const entries = Array.from(rec.map.entries());
								let idx = 0;
								function step() {
									if (idx >= entries.length) {
										req.result = null;
										fire(req, "onsuccess", { target: req });
										return;
									}
									const [k, v] = entries[idx++];
									req.result = { value: { key: k, value: v }, continue: step };
									fire(req, "onsuccess", { target: req });
								}
								step();
								return req;
							},
							get: (key) => {
								const req = { result: null, onsuccess: null, onerror: null, error: null };
								const exists = rec.map.has(key);
								req.result = exists ? { key, value: rec.map.get(key) } : undefined;
								if (pauseGet) {
									const notify = pauseGet;
									pauseGet = null;
									resumeGet = () => fire(req, "onsuccess", { target: req });
									notify();
								} else {
									fire(req, "onsuccess", { target: req });
								}
								return req;
							},
							put: (row) => {
								if (typeof row.value === "string" && row.value.includes("__QUOTA_FAIL__")) {
									txFailed = true;
									tx.error = new DOMException("quota", "QuotaExceededError");
									fire(tx, "onerror", { target: tx });
									return { error: tx.error, onerror: null };
								}
								rec.map.set(row.key, row.value);
								return { error: null, onerror: null };
							},
							delete: (key) => { rec.map.delete(key); },
						});
						if (mode === "readwrite") {
							setTimeout(() => {
								if (!tx.aborted && !txFailed && typeof tx.oncomplete === "function") tx.oncomplete({ target: tx });
							}, 10);
						}
						return tx;
					},
				};
			}
			return {
				pauseGet: (notify) => { pauseGet = notify; },
				resumeGet: () => { if (resumeGet) { resumeGet(); resumeGet = null; } },
				open: (name) => {
					const req = { result: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null, error: null };
					const db = makeDB(name);
					req.result = db;
					setTimeout(() => {
						if (!db.objectStoreNames.contains("kv") && typeof req.onupgradeneeded === "function") {
							req.onupgradeneeded({ target: req });
						}
						if (typeof req.onsuccess === "function") req.onsuccess({ target: req });
					}, 0);
					return req;
				},
			};
		})()
	`
	factory := js.Global().Call("eval", mockJS)
	withStorageProperty(t, "indexedDB", map[string]any{"value": factory, "writable": true})

	s1, err := OpenIndexedDB(ctx, "if2112-js-test")
	if err != nil {
		t.Fatalf("OpenIndexedDB with mock failed: %v", err)
	}
	if err := s1.Set("dynasty.save1", "payload-1"); err != nil {
		t.Fatalf("Set failed: %v", err)
	}
	if err := s1.Flush(ctx); err != nil {
		t.Fatalf("Flush failed: %v", err)
	}
	_ = s1.Close()

	// Re-open same DB and confirm cursor hydration restored dynasty.save1.
	s2, err := OpenIndexedDB(ctx, "if2112-js-test")
	if err != nil {
		t.Fatalf("reopen OpenIndexedDB failed: %v", err)
	}
	defer s2.Close()
	if got, ok := s2.Get("dynasty.save1"); !ok || got != "payload-1" {
		t.Fatalf("hydrated Get = (%q, %v), want payload-1", got, ok)
	}

	// 3. Two-tab CAS conflict & quota error verification on real JS IndexedDB mock.
	s3, err := OpenIndexedDB(ctx, "if2112-js-test")
	if err != nil {
		t.Fatalf("second tab OpenIndexedDB failed: %v", err)
	}
	defer s3.Close()
	if _, _, err := s2.SwapIfMatch(ctx, "dynasty.save1", "payload-1", true, "payload-tab2"); err != nil {
		t.Fatalf("s2 SwapIfMatch failed: %v", err)
	}
	actual, exists, err := s3.SwapIfMatch(ctx, "dynasty.save1", "payload-1", true, "payload-tab3")
	if !errors.Is(err, ErrConflict) || !exists || actual != "payload-tab2" {
		t.Fatalf("s3 stale SwapIfMatch = (%q, %v, %v), want (payload-tab2, true, ErrConflict)", actual, exists, err)
	}
	if got, ok := s3.Get("dynasty.save1"); !ok || got != "payload-tab2" {
		t.Fatalf("expected s3 cache updated to payload-tab2, got (%q, %v)", got, ok)
	}

	// Quota error on async Set must persist in Flush even after a smaller write and roll back s3.cache.
	if err := s3.Set("dynasty.big", "__QUOTA_FAIL__"); err != nil {
		t.Fatal(err)
	}
	if err := s3.Set("dynasty.small", "ok"); err != nil {
		t.Fatal(err)
	}
	if err := s3.Flush(ctx); err == nil {
		t.Fatal("expected Flush to report earlier QuotaExceededError")
	}
	if _, ok := s3.Get("dynasty.big"); ok {
		t.Fatal("expected s3.cache rolled back for failed key dynasty.big")
	}
	if err := s3.SetDurable(ctx, "dynasty.big", "__QUOTA_FAIL__"); err == nil || !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("SetDurable quota failure = %v, want ErrQuotaExceeded", err)
	}
	// A fresh read returns its durable value without undoing a local pending Set.
	wait, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	entered := make(chan struct{}, 1)
	notify := js.FuncOf(func(js.Value, []js.Value) any {
		entered <- struct{}{}
		return nil
	})
	defer notify.Release()
	factory.Call("pauseGet", notify)
	defer factory.Call("resumeGet")
	readDone := make(chan idbOpResult, 1)
	go func() {
		v, exists, err := s2.ReadFresh(wait, "dynasty.save1")
		readDone <- idbOpResult{value: v, exists: exists, err: err}
	}()
	select {
	case <-entered:
	case <-wait.Done():
		t.Fatal(wait.Err())
	}
	if err := s2.Set("dynasty.save1", "queued"); err != nil {
		t.Fatal(err)
	}
	factory.Call("resumeGet")
	if read := <-readDone; read.err != nil || !read.exists || read.value != "payload-tab2" {
		t.Fatalf("ReadFresh = %+v, want previous durable value payload-tab2", read)
	}
	if err := s2.Flush(wait); err != nil {
		t.Fatal(err)
	}
	if got, exists := s2.Get("dynasty.save1"); !exists || got != "queued" {
		t.Fatalf("Get after Flush = (%q, %v), want queued", got, exists)
	}
}

// quotaBackend refuses every write, like a browser with a full quota.
type quotaBackend struct{ *MemoryBackend }

var errQuota = errors.New("QuotaExceededError")

func (quotaBackend) Set(string, string) error { return errQuota }

func TestIndexedDBJSFallbackReportsEarlyWriteThatFailedToReplay(t *testing.T) {
	ctx := context.Background()
	withStorageProperty(t, "indexedDB", map[string]any{"value": js.Undefined(), "writable": true})
	s := OpenIndexedDBAsync("replay-fail", IndexedDBOptions{Fallback: quotaBackend{NewMemoryBackend()}})
	// The open has not run yet: this write lands before hydration.
	if err := s.Set("early", "v"); err != nil {
		t.Fatal(err)
	}
	if err := s.AwaitReady(ctx); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.Get("early"); ok {
		t.Fatal("cache still holds a write the fallback refused")
	}
	if err := s.Flush(ctx); !errors.Is(err, errQuota) {
		t.Fatalf("Flush = %v, want the replay's quota error", err)
	}
	if err := s.Flush(ctx); err != nil {
		t.Fatalf("second Flush = %v, want the error reported once", err)
	}
	_ = s.Close()
}
