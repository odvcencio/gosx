package server

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func cachedRequest(target string) *http.Request {
	return httptest.NewRequest(http.MethodGet, target, nil)
}

func publicCacheState() *CacheState {
	cache := NewCacheState()
	cache.SetPolicy(CachePolicy{Public: true, MaxAge: time.Minute})
	cache.AddTags("docs-pages")
	return cache
}

// TestContentAddressedValidatorSeparatesBodies proves two different bodies
// never share a validator once the caller reports the body.
func TestContentAddressedValidatorSeparatesBodies(t *testing.T) {
	revalidator := NewRevalidator()
	bodies := [][]byte{
		[]byte("<p>first</p>"),
		[]byte("<p>second</p>"),
		[]byte(""),
		[]byte("<p>first</p> "),
	}
	seen := map[string]string{}
	for _, body := range bodies {
		headers := http.Header{}
		ApplyCacheHeadersForBody(cachedRequest("/cached"), headers, http.StatusOK, publicCacheState(), revalidator, body)
		etag := headers.Get("ETag")
		if etag == "" {
			t.Fatalf("body %q produced no validator", body)
		}
		if previous, ok := seen[etag]; ok {
			t.Fatalf("bodies %q and %q share validator %s", previous, body, etag)
		}
		seen[etag] = string(body)
	}
}

// TestContentAddressedValidatorIsStableForOneBody proves the validator repeats
// for the same body, so a conditional request still wins a 304.
func TestContentAddressedValidatorIsStableForOneBody(t *testing.T) {
	revalidator := NewRevalidator()
	body := []byte("<p>stable</p>")

	first := http.Header{}
	ApplyCacheHeadersForBody(cachedRequest("/cached"), first, http.StatusOK, publicCacheState(), revalidator, body)
	etag := first.Get("ETag")
	if etag == "" {
		t.Fatal("expected a validator for the first render")
	}

	second := http.Header{}
	conditional := cachedRequest("/cached")
	conditional.Header.Set("If-None-Match", etag)
	if !ApplyCacheHeadersForBody(conditional, second, http.StatusOK, publicCacheState(), revalidator, body) {
		t.Fatal("expected a 304 for an unchanged body")
	}
}

// TestContentAddressedValidatorRejectsStaleConditional proves a changed body
// beats a stale validator. Before the fix the validator ignored the body, so
// the same request produced a 304 with stale content.
func TestContentAddressedValidatorRejectsStaleConditional(t *testing.T) {
	revalidator := NewRevalidator()

	first := http.Header{}
	ApplyCacheHeadersForBody(cachedRequest("/cached"), first, http.StatusOK, publicCacheState(), revalidator, []byte("<p>render one</p>"))
	stale := first.Get("ETag")
	if stale == "" {
		t.Fatal("expected a validator for the first render")
	}

	second := http.Header{}
	conditional := cachedRequest("/cached")
	conditional.Header.Set("If-None-Match", stale)
	if ApplyCacheHeadersForBody(conditional, second, http.StatusOK, publicCacheState(), revalidator, []byte("<p>render two</p>")) {
		t.Fatal("stale validator won a 304 for a changed body")
	}
	if second.Get("ETag") == stale {
		t.Fatal("changed body kept the stale validator")
	}
}

// TestContentAddressedValidatorRotatesOnRevalidateTag proves an explicit
// revalidation still rotates the validator for an unchanged body.
func TestContentAddressedValidatorRotatesOnRevalidateTag(t *testing.T) {
	revalidator := NewRevalidator()
	body := []byte("<p>same</p>")

	first := http.Header{}
	ApplyCacheHeadersForBody(cachedRequest("/cached"), first, http.StatusOK, publicCacheState(), revalidator, body)
	etag := first.Get("ETag")

	revalidator.RevalidateTag("docs-pages")

	second := http.Header{}
	conditional := cachedRequest("/cached")
	conditional.Header.Set("If-None-Match", etag)
	if ApplyCacheHeadersForBody(conditional, second, http.StatusOK, publicCacheState(), revalidator, body) {
		t.Fatal("expected a 200 after RevalidateTag")
	}
	if next := second.Get("ETag"); next == "" || next == etag {
		t.Fatalf("validator after RevalidateTag = %q, want a new value", next)
	}
}

// TestRequestDerivedValidatorIgnoresBody documents the known limit of the
// bodyless path. Two renders of one request share one validator, so a caller
// that cannot report the body must accept a stale 304 until it revalidates.
func TestRequestDerivedValidatorIgnoresBody(t *testing.T) {
	revalidator := NewRevalidator()

	first := http.Header{}
	ApplyCacheHeaders(cachedRequest("/cached"), first, http.StatusOK, publicCacheState(), revalidator)
	second := http.Header{}
	ApplyCacheHeaders(cachedRequest("/cached"), second, http.StatusOK, publicCacheState(), revalidator)

	if first.Get("ETag") != second.Get("ETag") {
		t.Fatal("expected the bodyless validator to depend on the request only")
	}
	if state := publicCacheState(); state.ContentAddressed() {
		t.Fatal("a bodyless cache state must not report a content-addressed validator")
	}
}

// TestNoStoreAndNoCacheSkipAutomaticValidator proves a response that asks for a
// fresh body carries no automatic validator.
func TestNoStoreAndNoCacheSkipAutomaticValidator(t *testing.T) {
	for name, policy := range map[string]CachePolicy{
		"no-store": {NoStore: true},
		"no-cache": {NoCache: true},
	} {
		t.Run(name, func(t *testing.T) {
			cache := NewCacheState()
			cache.SetPolicy(policy)
			cache.AddTags("docs-pages")
			headers := http.Header{}
			if ApplyCacheHeaders(cachedRequest("/live"), headers, http.StatusOK, cache, NewRevalidator()) {
				t.Fatal("expected no 304 for a no-store or no-cache response")
			}
			if etag := headers.Get("ETag"); etag != "" {
				t.Fatalf("ETag = %q, want none", etag)
			}
		})
	}
}

// TestExplicitETagStaysAuthoritative proves an application ETag still wins.
func TestExplicitETagStaysAuthoritative(t *testing.T) {
	cache := publicCacheState()
	cache.SetETag("build-42")
	headers := http.Header{}
	ApplyCacheHeadersForBody(cachedRequest("/cached"), headers, http.StatusOK, cache, NewRevalidator(), []byte("<p>body</p>"))
	if got := headers.Get("ETag"); got != `"build-42"` {
		t.Fatalf("ETag = %q, want the explicit value", got)
	}
	if !cache.ContentAddressed() {
		t.Fatal("an explicit ETag must count as content addressed")
	}
}

// A present but non-matching If-None-Match must win over If-Modified-Since:
// falling through to the date check would 304 a changed body.
func TestStaleETagBeatsIfModifiedSince(t *testing.T) {
	revalidator := NewRevalidator()
	body := []byte("<p>new body</p>")
	ts := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

	cache := publicCacheState()
	cache.SetLastModified(ts)
	req := cachedRequest("/cached")
	req.Header.Set("If-None-Match", `"old"`)
	req.Header.Set("If-Modified-Since", ts.Format(http.TimeFormat))
	if ApplyCacheHeadersForBody(req, http.Header{}, http.StatusOK, cache, revalidator, body) {
		t.Fatal("stale ETag with matching If-Modified-Since won a 304 for a changed body")
	}

	// A matching ETag still returns 304.
	first := http.Header{}
	etagCache := publicCacheState()
	etagCache.SetLastModified(ts)
	ApplyCacheHeadersForBody(cachedRequest("/cached"), first, http.StatusOK, etagCache, revalidator, body)
	req2 := cachedRequest("/cached")
	req2.Header.Set("If-None-Match", first.Get("ETag"))
	req2.Header.Set("If-Modified-Since", ts.Add(-time.Hour).Format(http.TimeFormat))
	cache2 := publicCacheState()
	cache2.SetLastModified(ts)
	if !ApplyCacheHeadersForBody(req2, http.Header{}, http.StatusOK, cache2, revalidator, body) {
		t.Fatal("matching ETag did not win a 304")
	}
}

func TestConcurrentRevalidationNeverMovesVersionBackward(t *testing.T) {
	for round := 0; round < 20; round++ {
		store := NewInMemoryRevalidationStore()
		const callers = 32
		start := make(chan struct{})
		pathVersions := make(chan uint64, callers)
		tagVersions := make(chan uint64, callers)
		var wg sync.WaitGroup
		for i := 0; i < callers; i++ {
			wg.Add(2)
			go func() { defer wg.Done(); <-start; pathVersions <- store.RevalidatePath("/news") }()
			go func() { defer wg.Done(); <-start; tagVersions <- store.RevalidateTag("posts") }()
		}
		close(start)
		wg.Wait()
		close(pathVersions)
		close(tagVersions)
		var maxPath, maxTag uint64
		for v := range pathVersions {
			if v > maxPath {
				maxPath = v
			}
		}
		for v := range tagVersions {
			if v > maxTag {
				maxTag = v
			}
		}
		if got := store.PathVersion("/news"); got != maxPath {
			t.Fatalf("round %d: PathVersion = %d, want maximum returned %d", round, got, maxPath)
		}
		if got := store.TagVersion("posts"); got != maxTag {
			t.Fatalf("round %d: TagVersion = %d, want maximum returned %d", round, got, maxTag)
		}
	}
}

func TestApplyCacheHeadersMatchesETagOnSecondIfNoneMatchLine(t *testing.T) {
	cache := publicCacheState()
	cache.SetETag("new")
	req := cachedRequest("/cached")
	req.Header.Add("If-None-Match", `"old"`)
	req.Header.Add("If-None-Match", `"new"`)
	if !ApplyCacheHeaders(req, http.Header{}, http.StatusOK, cache, NewRevalidator()) {
		t.Fatal("matching ETag on second If-None-Match line did not produce a 304")
	}
}
