package route

import (
	"fmt"
	"strings"
	"time"

	"m31labs.dev/gosx/internal/fileroutes"
	"m31labs.dev/gosx/server"
)

// FileRouteConfig describes inheritable directory-scoped configuration loaded
// from `route.config.json`.
type FileRouteConfig struct {
	Cache     *FileRouteCacheConfig `json:"cache,omitempty"`
	CacheTags []string              `json:"cacheTags,omitempty"`
	Headers   map[string]string     `json:"headers,omitempty"`
	Prerender *bool                 `json:"prerender,omitempty"`
}

// PrerenderEnabled reports whether routes in this scope should be exported
// when the caller provides a default policy.
func (c FileRouteConfig) PrerenderEnabled(defaultValue bool) bool {
	if c.Prerender != nil {
		return *c.Prerender
	}
	return defaultValue
}

// FileRouteCacheConfig maps `route.config.json` cache directives onto
// `server.CachePolicy`.
type FileRouteCacheConfig struct {
	Public               *bool  `json:"public,omitempty"`
	Private              *bool  `json:"private,omitempty"`
	NoStore              *bool  `json:"noStore,omitempty"`
	NoCache              *bool  `json:"noCache,omitempty"`
	MaxAge               string `json:"maxAge,omitempty"`
	SMaxAge              string `json:"sMaxAge,omitempty"`
	StaleWhileRevalidate string `json:"staleWhileRevalidate,omitempty"`
	StaleIfError         string `json:"staleIfError,omitempty"`
	MustRevalidate       *bool  `json:"mustRevalidate,omitempty"`
	Immutable            *bool  `json:"immutable,omitempty"`
}

func scannedFileRouteConfig(config fileroutes.FileRouteConfig) FileRouteConfig {
	return FileRouteConfig{
		Cache:     (*FileRouteCacheConfig)(config.Cache),
		CacheTags: config.CacheTags,
		Headers:   config.Headers,
		Prerender: config.Prerender,
	}
}

func cloneFileRouteConfig(src FileRouteConfig) FileRouteConfig {
	return scannedFileRouteConfig(fileroutes.FileRouteConfig{
		Cache:     (*fileroutes.FileRouteCacheConfig)(src.Cache),
		CacheTags: src.CacheTags,
		Headers:   src.Headers,
		Prerender: src.Prerender,
	}.Clone())
}

func applyFileRouteConfig(ctx *RouteContext, config FileRouteConfig) error {
	if ctx == nil {
		return nil
	}
	policy, ok, err := config.cachePolicy()
	if err != nil {
		return err
	}
	if ok {
		ctx.Cache(policy)
	}
	for _, tag := range config.CacheTags {
		tag = strings.TrimSpace(tag)
		if tag == "" {
			continue
		}
		ctx.CacheTag(tag)
	}
	if len(config.Headers) > 0 {
		headers := ctx.Header()
		for key, value := range config.Headers {
			key = strings.TrimSpace(key)
			if key == "" {
				continue
			}
			headers.Set(key, value)
		}
	}
	return nil
}

func (c FileRouteConfig) cachePolicy() (server.CachePolicy, bool, error) {
	if c.Cache == nil || !(*fileroutes.FileRouteCacheConfig)(c.Cache).HasValues() {
		return server.CachePolicy{}, false, nil
	}
	policy := cachePolicyFromFileRouteCacheConfig(c.Cache)
	if err := applyFileRouteDuration(&policy.MaxAge, c.Cache.MaxAge, "cache.maxAge"); err != nil {
		return server.CachePolicy{}, true, err
	}
	if err := applyFileRouteDuration(&policy.SMaxAge, c.Cache.SMaxAge, "cache.sMaxAge"); err != nil {
		return server.CachePolicy{}, true, err
	}
	if err := applyFileRouteDuration(&policy.StaleWhileRevalidate, c.Cache.StaleWhileRevalidate, "cache.staleWhileRevalidate"); err != nil {
		return server.CachePolicy{}, true, err
	}
	if err := applyFileRouteDuration(&policy.StaleIfError, c.Cache.StaleIfError, "cache.staleIfError"); err != nil {
		return server.CachePolicy{}, true, err
	}
	return policy, true, nil
}

func cachePolicyFromFileRouteCacheConfig(cache *FileRouteCacheConfig) server.CachePolicy {
	if cache == nil {
		return server.CachePolicy{}
	}
	policy := server.CachePolicy{}
	if cache.Public != nil {
		policy.Public = *cache.Public
	}
	if cache.Private != nil {
		policy.Private = *cache.Private
	}
	if cache.NoStore != nil {
		policy.NoStore = *cache.NoStore
	}
	if cache.NoCache != nil {
		policy.NoCache = *cache.NoCache
	}
	if cache.MustRevalidate != nil {
		policy.MustRevalidate = *cache.MustRevalidate
	}
	if cache.Immutable != nil {
		policy.Immutable = *cache.Immutable
	}
	return policy
}

func applyFileRouteDuration(dst *time.Duration, value, field string) error {
	parsed, err := parseFileRouteDuration(value)
	if err != nil {
		return fmt.Errorf("%s: %w", field, err)
	}
	*dst = parsed
	return nil
}

// CachePolicy exposes the resolved cache policy for a file-route config.
func (c FileRouteConfig) CachePolicy() (server.CachePolicy, bool, error) {
	return c.cachePolicy()
}

func parseFileRouteDuration(value string) (time.Duration, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, nil
	}
	return time.ParseDuration(value)
}
