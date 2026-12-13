package lsp

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"

	"github.com/fsnotify/fsnotify"
	"m31labs.dev/gosx/internal/strictcomponent"
	"m31labs.dev/gosx/ir"
)

type goSchemaDir struct {
	files    map[string]strictcomponent.GoSchemaFile
	overlays map[string]strictcomponent.GoSchemaFile
	packages map[string]map[string]map[string]string
	err      error
	// siblings caches sibling .gsx summaries for this directory only.
	// It is dropped with the goSchemaDir on last close and cleared
	// whenever rebuild() changes packages or reload() changes err.
	siblings *siblingCache
}

func goDocumentPath(uri string) (string, bool) {
	path := URIToPath(uri)
	return path, filepath.IsAbs(path) && strictcomponent.IsCompanionGoFile(filepath.Base(path))
}

func gsxDocumentDir(uri string) (string, bool) {
	path := URIToPath(uri)
	return filepath.Dir(path), filepath.IsAbs(path) && strings.EqualFold(filepath.Ext(path), ".gsx")
}

func (s *server) openSchemaDir(uri string) {
	dir, ok := gsxDocumentDir(uri)
	if !ok || s.schemaDirs[dir] != nil {
		return
	}
	// Register before taking the first snapshot so changes during the read
	// are delivered as updates to the resulting snapshot.
	if s.watcher != nil {
		_ = s.watcher.Add(dir)
	}
	cache := &goSchemaDir{overlays: make(map[string]strictcomponent.GoSchemaFile), siblings: newSiblingCache()}
	s.schemaDirs[dir] = cache
	for path, overlay := range s.goBuffers {
		if filepath.Dir(path) == dir {
			cache.overlays[filepath.Base(path)] = overlay
		}
	}
	cache.reload(dir)
}

func (s *server) closeSchemaDir(uri string) {
	dir, ok := gsxDocumentDir(uri)
	if !ok || s.schemaDirs[dir] == nil {
		return
	}
	for other := range s.docs {
		if siblingDir, ok := gsxDocumentDir(other); ok && siblingDir == dir {
			return
		}
	}
	delete(s.schemaDirs, dir)
	if s.watcher != nil {
		_ = s.watcher.Remove(dir)
	}
}

func (cache *goSchemaDir) reload(dir string) bool {
	var previousError string
	if cache.err != nil {
		previousError = cache.err.Error()
	}
	cache.files, cache.err = strictcomponent.ReadGoSchemaDir(dir)
	changed := cache.rebuild()
	if (cache.err != nil && previousError != cache.err.Error()) || (cache.err == nil && previousError != "") {
		cache.siblings.clear()
	}
	if cache.err != nil {
		return changed || previousError != cache.err.Error()
	}
	return changed || previousError != ""
}

func (cache *goSchemaDir) rebuild() bool {
	packages := strictcomponent.MergeGoSchemaFiles(cache.files, cache.overlays)
	if reflect.DeepEqual(cache.packages, packages) {
		return false
	}
	cache.packages = packages
	cache.siblings.clear()
	return true
}

// schemaLookup only reads the in-memory package snapshot. It is used for
// diagnostics and editor requests, including requests with incomplete GSX.
func (s *server) schemaLookup(uri string) schemaLookup {
	dir, _ := gsxDocumentDir(uri)
	cache := s.schemaDirs[dir]
	if cache == nil {
		return nil
	}
	return func(packageName string) (ir.GoStructSchemas, error) {
		schemas := ir.GoStructSchemas(cache.packages[packageName])
		if len(schemas) == 0 {
			return schemas, cache.err
		}
		return schemas, nil
	}
}

func (s *server) updateGoBuffer(path string, text *string) error {
	dir, name := filepath.Dir(path), filepath.Base(path)
	cache := s.schemaDirs[dir]
	if text == nil {
		delete(s.goBuffers, path)
		if cache != nil {
			delete(cache.overlays, name)
		}
	} else {
		overlay := strictcomponent.ParseGoSchemaFile(path, []byte(*text))
		s.goBuffers[path] = overlay
		if cache != nil {
			cache.overlays[name] = overlay
		}
	}
	if cache != nil && cache.rebuild() {
		return s.publishDirDiagnostics(dir)
	}
	return nil
}

func (s *server) updateGoFile(path string) error {
	dir, name := filepath.Dir(path), filepath.Base(path)
	cache := s.schemaDirs[dir]
	if cache == nil || !strictcomponent.IsCompanionGoFile(name) {
		return nil
	}
	if cache.err != nil {
		if cache.reload(dir) {
			return s.publishDirDiagnostics(dir)
		}
		return nil
	}
	if _, err := os.Stat(path); os.IsNotExist(err) {
		// Removed/renamed away: drop the disk entry so former filenames do
		// not accumulate. Any editor overlay in cache.overlays is retained.
		delete(cache.files, name)
	} else {
		cache.files[name] = strictcomponent.ReadGoSchemaFile(path)
	}
	if cache.rebuild() {
		return s.publishDirDiagnostics(dir)
	}
	return nil
}

func (s *server) handleSchemaEvent(event fsnotify.Event) error {
	if !event.Has(fsnotify.Create | fsnotify.Write | fsnotify.Remove | fsnotify.Rename) {
		return nil
	}
	return s.updateGoFile(event.Name)
}

func (s *server) refreshSchemaDirs() error {
	for dir, cache := range s.schemaDirs {
		if cache.reload(dir) {
			if err := s.publishDirDiagnostics(dir); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *server) publishDirDiagnostics(dir string) error {
	for uri := range s.docs {
		if otherDir, ok := gsxDocumentDir(uri); ok && otherDir == dir {
			if err := s.publishDiagnostics(uri); err != nil {
				return err
			}
		}
	}
	return nil
}
