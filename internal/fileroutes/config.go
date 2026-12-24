package fileroutes

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
)

// FileRouteConfig is the content of a route.config.json file. The type
// of the same name in package route has the same fields. The names match because
// encoding/json puts them in the errors that users see.
type FileRouteConfig struct {
	Cache     *FileRouteCacheConfig `json:"cache,omitempty"`
	CacheTags []string              `json:"cacheTags,omitempty"`
	Headers   map[string]string     `json:"headers,omitempty"`
	Prerender *bool                 `json:"prerender,omitempty"`
}

// FileRouteCacheConfig holds the cache directives of a FileRouteConfig. The
// type of the same name in package route has the same fields.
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

func readConfig(path string) (FileRouteConfig, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return FileRouteConfig{}, err
	}

	var config FileRouteConfig
	if err := json.Unmarshal(data, &config); err != nil {
		return FileRouteConfig{}, fmt.Errorf("decode %s: %w", path, err)
	}
	return config, nil
}

func collectConfig(dir string, dirs map[string]*routeDir) FileRouteConfig {
	var merged FileRouteConfig
	for _, current := range ParentDirs(dir) {
		entry := dirs[current]
		if entry == nil || !entry.HasConfig {
			continue
		}
		merged = mergeConfig(merged, entry.Config)
	}
	return merged
}

func mergeConfig(base, next FileRouteConfig) FileRouteConfig {
	merged := base.Clone()
	merged.Cache = mergeCacheConfig(merged.Cache, next.Cache)
	merged.CacheTags = AppendUnique(merged.CacheTags, next.CacheTags...)
	if len(next.Headers) > 0 {
		if merged.Headers == nil {
			merged.Headers = make(map[string]string, len(next.Headers))
		}
		for key, value := range next.Headers {
			key = strings.TrimSpace(key)
			if key == "" {
				continue
			}
			merged.Headers[key] = value
		}
	}
	if next.Prerender != nil {
		merged.Prerender = cloneBoolPointer(next.Prerender)
	}
	return merged
}

// Clone returns a copy that shares no memory with src.
func (src FileRouteConfig) Clone() FileRouteConfig {
	dst := FileRouteConfig{
		Cache:     cloneCacheConfig(src.Cache),
		CacheTags: append([]string(nil), src.CacheTags...),
		Prerender: cloneBoolPointer(src.Prerender),
	}
	if len(src.Headers) > 0 {
		dst.Headers = make(map[string]string, len(src.Headers))
		for key, value := range src.Headers {
			dst.Headers[key] = value
		}
	}
	return dst
}

func mergeCacheConfig(base, next *FileRouteCacheConfig) *FileRouteCacheConfig {
	if base == nil && next == nil {
		return nil
	}
	merged := cloneCacheConfig(base)
	if merged == nil {
		merged = &FileRouteCacheConfig{}
	}
	if next == nil {
		return merged
	}
	overrideExclusiveCacheBool(&merged.Public, &merged.Private, next.Public)
	overrideExclusiveCacheBool(&merged.Private, &merged.Public, next.Private)
	overrideCacheBool(&merged.NoStore, next.NoStore)
	overrideCacheBool(&merged.NoCache, next.NoCache)
	overrideCacheString(&merged.MaxAge, next.MaxAge)
	overrideCacheString(&merged.SMaxAge, next.SMaxAge)
	overrideCacheString(&merged.StaleWhileRevalidate, next.StaleWhileRevalidate)
	overrideCacheString(&merged.StaleIfError, next.StaleIfError)
	overrideCacheBool(&merged.MustRevalidate, next.MustRevalidate)
	overrideCacheBool(&merged.Immutable, next.Immutable)
	if !merged.HasValues() {
		return nil
	}
	return merged
}

func overrideExclusiveCacheBool(dst, opposite **bool, next *bool) {
	if next == nil {
		return
	}
	*dst = cloneBoolPointer(next)
	if *next {
		*opposite = boolPointer(false)
	}
}

func overrideCacheBool(dst **bool, next *bool) {
	if next != nil {
		*dst = cloneBoolPointer(next)
	}
}

func overrideCacheString(dst *string, next string) {
	if next != "" {
		*dst = next
	}
}

func cloneCacheConfig(src *FileRouteCacheConfig) *FileRouteCacheConfig {
	if src == nil {
		return nil
	}
	return &FileRouteCacheConfig{
		Public:               cloneBoolPointer(src.Public),
		Private:              cloneBoolPointer(src.Private),
		NoStore:              cloneBoolPointer(src.NoStore),
		NoCache:              cloneBoolPointer(src.NoCache),
		MaxAge:               src.MaxAge,
		SMaxAge:              src.SMaxAge,
		StaleWhileRevalidate: src.StaleWhileRevalidate,
		StaleIfError:         src.StaleIfError,
		MustRevalidate:       cloneBoolPointer(src.MustRevalidate),
		Immutable:            cloneBoolPointer(src.Immutable),
	}
}

// HasValues reports whether any directive is set.
func (c *FileRouteCacheConfig) HasValues() bool {
	if c == nil {
		return false
	}
	return c.Public != nil ||
		c.Private != nil ||
		c.NoStore != nil ||
		c.NoCache != nil ||
		c.MaxAge != "" ||
		c.SMaxAge != "" ||
		c.StaleWhileRevalidate != "" ||
		c.StaleIfError != "" ||
		c.MustRevalidate != nil ||
		c.Immutable != nil
}

// AppendUnique appends the trimmed values that are not empty and not in dst yet.
func AppendUnique(dst []string, values ...string) []string {
	seen := make(map[string]struct{}, len(dst))
	for _, value := range dst {
		seen[value] = struct{}{}
	}
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		dst = append(dst, value)
	}
	return dst
}

func cloneBoolPointer(src *bool) *bool {
	if src == nil {
		return nil
	}
	value := *src
	return &value
}

func boolPointer(value bool) *bool {
	return &value
}
