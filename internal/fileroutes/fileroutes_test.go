package fileroutes

import "testing"

func TestMergeCacheConfigOverridesPolicyAndCollapsesEmpty(t *testing.T) {
	base := &FileRouteCacheConfig{
		Public:               boolPointer(true),
		MaxAge:               "30s",
		StaleWhileRevalidate: "2m",
	}
	next := &FileRouteCacheConfig{
		Private:        boolPointer(true),
		Public:         boolPointer(false),
		MaxAge:         "45s",
		StaleIfError:   "10m",
		Immutable:      boolPointer(true),
		MustRevalidate: boolPointer(true),
	}

	merged := mergeCacheConfig(base, next)
	if merged == nil {
		t.Fatal("expected merged cache config")
	}
	if merged.Private == nil || !*merged.Private {
		t.Fatalf("expected private override, got %#v", merged.Private)
	}
	if merged.Public == nil || *merged.Public {
		t.Fatalf("expected public to be false after private override, got %#v", merged.Public)
	}
	if merged.MaxAge != "45s" {
		t.Fatalf("expected maxAge override, got %q", merged.MaxAge)
	}
	if merged.StaleWhileRevalidate != "2m" {
		t.Fatalf("expected inherited stale-while-revalidate, got %q", merged.StaleWhileRevalidate)
	}
	if merged.StaleIfError != "10m" {
		t.Fatalf("expected stale-if-error override, got %q", merged.StaleIfError)
	}
	if merged.Immutable == nil || !*merged.Immutable {
		t.Fatalf("expected immutable override, got %#v", merged.Immutable)
	}
	if merged.MustRevalidate == nil || !*merged.MustRevalidate {
		t.Fatalf("expected must-revalidate override, got %#v", merged.MustRevalidate)
	}

	if got := mergeCacheConfig(nil, &FileRouteCacheConfig{}); got != nil {
		t.Fatalf("expected empty cache config to collapse to nil, got %#v", got)
	}
}

func TestMergeConfigTrimsHeadersTagsAndOverridesPrerender(t *testing.T) {
	trueValue := true
	falseValue := false
	base := FileRouteConfig{
		CacheTags: []string{"root"},
		Headers: map[string]string{
			"X-Root": "1",
		},
		Prerender: &trueValue,
	}
	next := FileRouteConfig{
		CacheTags: []string{" docs ", "", "root"},
		Headers: map[string]string{
			" X-Docs ": "2",
			"   ":      "ignored",
		},
		Prerender: &falseValue,
	}

	merged := mergeConfig(base, next)
	if len(merged.CacheTags) != 2 || merged.CacheTags[0] != "root" || merged.CacheTags[1] != "docs" {
		t.Fatalf("expected trimmed unique cache tags, got %#v", merged.CacheTags)
	}
	if got := merged.Headers["X-Docs"]; got != "2" {
		t.Fatalf("expected trimmed docs header key, got %#v", merged.Headers)
	}
	if _, ok := merged.Headers["   "]; ok {
		t.Fatalf("expected blank header key to be ignored, got %#v", merged.Headers)
	}
	if merged.Prerender == nil || *merged.Prerender {
		t.Fatalf("expected child prerender override to false, got %#v", merged.Prerender)
	}
}

func TestBuildFileRouteSkipsGroupsAndCapturesCatchAll(t *testing.T) {
	routePath, pattern, params := buildRoute([]string{"(marketing)", "docs", "[...slug]"})
	if routePath != "/docs/{slug...}" || pattern != "/docs/{slug...}" {
		t.Fatalf("unexpected route values: path=%q pattern=%q", routePath, pattern)
	}
	if len(params) != 1 || params[0] != "slug" {
		t.Fatalf("unexpected params: %#v", params)
	}
}
