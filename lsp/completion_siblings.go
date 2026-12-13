package lsp

import (
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const maxSiblingCacheEntries = 256

// siblingSummary is immutable after construction; slices/maps are cloned
// before being shared into per-request result maps.
type siblingSummary struct {
	content    string
	pkg        string
	components []discoveredComponent
	structs    map[string][]propField
}

// siblingCache is a plain per-directory map, keyed by absolute path.
// Dispatch is serialized by server.Serve, so no locking is needed.
// goSchemaDir owns one and drops it on last close or schema change.
type siblingCache struct {
	entries map[string]*siblingSummary
}

func newSiblingCache() *siblingCache {
	return &siblingCache{entries: make(map[string]*siblingSummary)}
}

func (c *siblingCache) clear() {
	if c != nil {
		clear(c.entries)
	}
}

func absClean(p string) string {
	a, err := filepath.Abs(filepath.Clean(p))
	if err != nil {
		return filepath.Clean(p)
	}
	return a
}

func packageOf(path, text string, progPkg string) string {
	if progPkg != "" {
		return progPkg
	}
	f, err := parser.ParseFile(token.NewFileSet(), path, text, parser.PackageClauseOnly)
	if err == nil && f != nil && f.Name != nil {
		return f.Name.Name
	}
	return ""
}

func (c *siblingCache) get(key, content string) *siblingSummary {
	if c == nil {
		return nil
	}
	s, ok := c.entries[key]
	if !ok || s.content != content {
		return nil
	}
	return s
}

// put inserts a new entry only while under the per-directory bound;
// updating an existing path is always allowed.
func (c *siblingCache) put(key string, s *siblingSummary) {
	if c == nil || (len(c.entries) >= maxSiblingCacheEntries && c.entries[key] == nil) {
		return
	}
	c.entries[key] = s
}

func buildSiblingSummary(full, name, text string, schemas schemaLookup) *siblingSummary {
	s := &siblingSummary{content: text, structs: structsFromMap(text)}
	sibIdx, _ := indexSourceWithSchemas(full, []byte(text), schemas)
	s.pkg = packageOf(full, text, pkgOfProgram(sibIdx))
	if sibIdx.program != nil {
		for _, c := range sibIdx.program.Components {
			s.components = append(s.components, discoveredComponent{
				Name: c.Name, PropsName: c.PropsName, PropsType: c.PropsType,
				Detail: componentSignature(c), Description: componentDescription(c) + " (" + name + ")",
				Span: c.Span,
			})
		}
	} else {
		for _, c := range extractComponentsFallback(text) {
			c.Description += " (" + name + ")"
			s.components = append(s.components, c)
		}
	}
	return s
}

func pkgOfProgram(idx sourceIndex) string {
	if idx.program != nil {
		return idx.program.Package
	}
	return ""
}

func addSiblingSymbols(path, currentText string, idx sourceIndex, comps map[string]discoveredComponent, structs map[string][]propField, schemas schemaLookup, cache *siblingCache, open map[string]string) {
	current := absClean(path)
	dir := filepath.Dir(current)
	currentPkg := packageOf(path, currentText, pkgOfProgram(idx))

	// Merge open and on-disk files once. Sorting absolute paths keeps the
	// original lexical precedence, including for never-saved documents.
	entries, err := os.ReadDir(dir)
	if err != nil && len(open) == 0 {
		return
	}
	paths := make(map[string]bool)
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		ext := strings.ToLower(filepath.Ext(entry.Name()))
		if ext == ".gsx" || (ext == ".go" && schemas == nil) {
			paths[filepath.Join(dir, entry.Name())] = true
		}
	}
	for full := range open {
		if filepath.Dir(full) == dir {
			paths[full] = true
		}
	}
	if cache != nil {
		for full := range cache.entries {
			if !paths[full] {
				delete(cache.entries, full)
			}
		}
	}
	delete(paths, current)
	names := make([]string, 0, len(paths))
	for full := range paths {
		names = append(names, full)
	}
	sort.Strings(names)
	for _, full := range names {
		text, ok := open[full]
		if !ok {
			data, err := os.ReadFile(full)
			if err != nil {
				continue
			}
			text = string(data)
		}
		if strings.EqualFold(filepath.Ext(full), ".go") {
			extractStructsFromGoFile(text, structs)
			continue
		}
		summary := cache.get(full, text)
		if summary == nil {
			summary = buildSiblingSummary(full, filepath.Base(full), text, schemas)
			cache.put(full, summary)
		}
		if currentPkg != "" && summary.pkg != "" && summary.pkg != currentPkg {
			continue
		}
		for k, v := range summary.structs {
			if _, exists := structs[k]; !exists {
				cp := make([]propField, len(v))
				copy(cp, v)
				structs[k] = cp
			}
		}
		for _, c := range summary.components {
			if _, exists := comps[c.Name]; !exists {
				comps[c.Name] = c
			}
		}
	}
}

func (s *server) completeDocument(uri, source string, pos Position) []CompletionItem {
	dir, _ := gsxDocumentDir(uri)
	var cache *siblingCache
	if d := s.schemaDirs[dir]; d != nil {
		cache = d.siblings
	}
	var open map[string]string
	for u, txt := range s.docs {
		if u == uri {
			continue
		}
		if other, ok := gsxDocumentDir(u); ok && other == dir {
			if open == nil {
				open = make(map[string]string)
			}
			open[URIToPath(u)] = txt
		}
	}
	return completeWithSchemasAndSiblings(URIToPath(uri), []byte(source), pos, s.schemaLookup(uri), cache, open)
}
