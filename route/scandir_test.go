package route

import (
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"m31labs.dev/gosx/internal/fileroutes"
)

// TestScanDirKeepsEveryScannedField compares ScanDir with the scanner behind it
// field by field, so a field added to one side cannot get lost on the way.
func TestScanDirKeepsEveryScannedField(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"page.gsx", "layout.gsx", "not-found.gsx", "error.gsx", "docs/_slug/page.gsx", "docs/layout.gsx", "docs/_slug/not-found.gsx", "docs/error.html"} {
		writeRouteFile(t, root, name, "package app\n")
	}
	writeRouteFile(t, root, "docs/route.config.json", `{"cache":{"public":true,"private":false,"noStore":false,"noCache":true,"maxAge":"1s","sMaxAge":"2s","staleWhileRevalidate":"3s","staleIfError":"4s","mustRevalidate":true,"immutable":true},"cacheTags":["docs"],"headers":{"X-Docs":"1"},"prerender":true}`)

	want, err := fileroutes.Scan(root)
	if err != nil {
		t.Fatal(err)
	}
	got, err := ScanDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Pages) != 2 || got.NotFound == nil || got.Error == nil || len(got.NotFoundScopes) != 1 {
		t.Fatalf("scan found %d pages, not-found %v, error %v and %d scopes", len(got.Pages), got.NotFound, got.Error, len(got.NotFoundScopes))
	}
	compareExportedFields(t, "FileRoutes", reflect.ValueOf(got), reflect.ValueOf(want))
	if docs := got.Pages[1]; docs.FilePath != filepath.Join(root, "docs", "_slug", "page.gsx") || docs.ErrorPage == nil || docs.Config.Cache == nil {
		t.Fatalf("the docs page misses its error page or its config: %+v", docs)
	}
}

// encoding/json names the Go type in its errors. The scanner decodes into its own
// types, and the error still has to show the names of this package. For a nested
// field Go 1.28 names the outermost type and earlier versions the innermost one.
func TestScanDirNamesPublicTypesInConfigErrors(t *testing.T) {
	for _, tc := range []struct {
		config string
		want   []string // one of these
	}{
		{`{"cache":{"public":"yes"}}`, []string{
			"Go struct field FileRouteCacheConfig.cache.public of type bool",
			"Go struct field FileRouteConfig.cache.public of type bool",
		}},
		{`{"cacheTags":"docs"}`, []string{"Go struct field FileRouteConfig.cacheTags of type []string"}},
	} {
		root := t.TempDir()
		writeRouteFile(t, root, "page.gsx", "package app\n")
		writeRouteFile(t, root, "route.config.json", tc.config)
		_, err := ScanDir(root)
		if err == nil || !slices.ContainsFunc(tc.want, func(text string) bool { return strings.Contains(err.Error(), text) }) {
			t.Errorf("ScanDir with %s: error %v, want one of %q in it", tc.config, err, tc.want)
		}
	}
}

func compareExportedFields(t *testing.T, path string, got, want reflect.Value) {
	t.Helper()
	switch got.Kind() {
	case reflect.Struct:
		for i := range want.NumField() {
			if name := want.Type().Field(i).Name; !got.FieldByName(name).IsValid() {
				t.Errorf("%s has no field %s", path, name)
			}
		}
		for i := range got.NumField() {
			field := got.Type().Field(i)
			if !field.IsExported() {
				continue
			}
			other := want.FieldByName(field.Name)
			if !other.IsValid() {
				t.Errorf("the scanner has no field for %s.%s", path, field.Name)
				continue
			}
			compareExportedFields(t, path+"."+field.Name, got.Field(i), other)
		}
	case reflect.Pointer:
		if got.IsNil() != want.IsNil() {
			t.Errorf("%s: nil = %v, want %v", path, got.IsNil(), want.IsNil())
		} else if !got.IsNil() {
			compareExportedFields(t, path, got.Elem(), want.Elem())
		}
	case reflect.Slice:
		if got.Len() != want.Len() {
			t.Errorf("%s has %d items, want %d", path, got.Len(), want.Len())
			return
		}
		for i := range got.Len() {
			compareExportedFields(t, path, got.Index(i), want.Index(i))
		}
	default:
		if !reflect.DeepEqual(got.Interface(), want.Interface()) {
			t.Errorf("%s = %v, want %v", path, got, want)
		}
	}
}
