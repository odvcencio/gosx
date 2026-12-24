// Package fileroutes finds the pages, layouts and special pages of a directory
// that uses file routing. route.ScanDir returns its result, and strictcheck uses
// it to know which files an application serves without importing the router.
package fileroutes

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

// Page is one discovered page file. route.FilePage has the same exported fields.
type Page struct {
	Root      string
	FilePath  string
	Source    string
	Dir       string
	RoutePath string
	Pattern   string
	Params    []string
	Layouts   []string
	Config    FileRouteConfig
	ErrorPage *Page
}

// Routes is the result of a scan. See route.FileRoutes.
type Routes struct {
	Pages          []Page
	NotFound       *Page
	Error          *Page
	NotFoundScopes []Scope
}

// Scope is a directory with a special page of its own. See route.FileRouteScope.
type Scope struct {
	Dir       string
	RoutePath string
	Pattern   string
	Params    []string
	Page      Page
}

type routeDir struct {
	Rel       string
	Layout    string
	Config    FileRouteConfig
	HasConfig bool
	NotFound  *Page
	Error     *Page
}

type scanner struct {
	root  string
	dirs  map[string]*routeDir
	pages []Page
}

// Scan implements route.ScanDir.
func Scan(root string) (Routes, error) {
	root, err := filepath.Abs(root)
	if err != nil {
		return Routes{}, fmt.Errorf("resolve %s: %w", root, err)
	}
	s := newScanner(root)
	err = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		return s.visit(path, info)
	})
	if err != nil {
		return Routes{}, err
	}
	return s.build()
}

func newScanner(root string) *scanner {
	return &scanner{
		root: root,
		dirs: map[string]*routeDir{
			"": {Rel: ""},
		},
	}
}

func (s *scanner) visit(path string, info os.FileInfo) error {
	if info.IsDir() {
		return s.visitDir(path, info)
	}
	if info.Name() == "route.config.json" {
		return s.visitConfig(path)
	}
	return s.visitRouteFile(path, info.Name())
}

func (s *scanner) visitDir(path string, info os.FileInfo) error {
	if path != s.root && strings.HasPrefix(info.Name(), ".") {
		return filepath.SkipDir
	}
	rel, err := s.relativePath(path)
	if err != nil {
		return err
	}
	ensureDir(s.dirs, NormalizeDir(rel))
	return nil
}

func (s *scanner) visitConfig(path string) error {
	rel, err := s.relativePath(path)
	if err != nil {
		return err
	}
	dirEntry := ensureDir(s.dirs, NormalizeDir(filepath.Dir(filepath.ToSlash(rel))))
	config, err := readConfig(path)
	if err != nil {
		return err
	}
	dirEntry.Config = config
	dirEntry.HasConfig = true
	return nil
}

func (s *scanner) visitRouteFile(path, name string) error {
	kind, ok := fileKind(name)
	if !ok {
		return nil
	}
	page, _, err := pageFromPath(s.root, path)
	if err != nil {
		return err
	}
	dirEntry := ensureDir(s.dirs, page.Dir)
	switch kind {
	case "page":
		s.pages = append(s.pages, page)
	case "layout":
		if dirEntry.Layout != "" {
			return fmt.Errorf("multiple layout files in %s: %s and %s", dirEntry.Rel, filepath.Base(dirEntry.Layout), filepath.Base(path))
		}
		dirEntry.Layout = path
	case "not_found":
		if dirEntry.NotFound != nil {
			return fmt.Errorf("multiple not-found files in %s: %s and %s", dirEntry.Rel, filepath.Base(dirEntry.NotFound.FilePath), filepath.Base(path))
		}
		dirEntry.NotFound = clonePage(page)
	case "error":
		if dirEntry.Error != nil {
			return fmt.Errorf("multiple error files in %s: %s and %s", dirEntry.Rel, filepath.Base(dirEntry.Error.FilePath), filepath.Base(path))
		}
		dirEntry.Error = clonePage(page)
	}
	return nil
}

func (s *scanner) relativePath(path string) (string, error) {
	rel, err := filepath.Rel(s.root, path)
	if err != nil {
		return "", fmt.Errorf("relative path %s: %w", path, err)
	}
	return rel, nil
}

func (s *scanner) build() (Routes, error) {
	result := Routes{
		Pages: make([]Page, 0, len(s.pages)),
	}
	for _, page := range s.pages {
		result.Pages = append(result.Pages, s.decoratePage(page))
	}
	s.applyRootSpecialPages(&result)
	if err := s.appendScopedNotFoundPages(&result); err != nil {
		return Routes{}, err
	}
	sortResults(&result)
	return result, nil
}

func (s *scanner) decoratePage(page Page) Page {
	page.Layouts = collectLayouts(page.Dir, s.dirs)
	page.Config = collectConfig(page.Dir, s.dirs)
	page.ErrorPage = nearestErrorPage(page.Dir, s.dirs)
	return page
}

func (s *scanner) applyRootSpecialPages(result *Routes) {
	rootDir := s.dirs[""]
	if rootDir == nil {
		return
	}
	if rootDir.NotFound != nil {
		page := s.decoratePage(clonePageValue(*rootDir.NotFound))
		result.NotFound = &page
	}
	if rootDir.Error != nil {
		page := s.decoratePage(clonePageValue(*rootDir.Error))
		result.Error = &page
	}
}

func (s *scanner) appendScopedNotFoundPages(result *Routes) error {
	scopePatterns := make(map[string]string)
	for _, dir := range sortDirs(s.dirs) {
		if dir.Rel == "" || dir.NotFound == nil {
			continue
		}
		page := s.decoratePage(clonePageValue(*dir.NotFound))
		scope := Scope{
			Dir:       dir.Rel,
			RoutePath: page.RoutePath,
			Pattern:   page.Pattern,
			Params:    append([]string(nil), page.Params...),
			Page:      page,
		}
		if other, ok := scopePatterns[scope.Pattern]; ok {
			return fmt.Errorf("ambiguous scoped not-found pages for %s: %s and %s", scope.Pattern, other, scope.Page.Source)
		}
		scopePatterns[scope.Pattern] = scope.Page.Source
		result.NotFoundScopes = append(result.NotFoundScopes, scope)
	}
	return nil
}

func sortResults(result *Routes) {
	sort.Slice(result.Pages, func(i, j int) bool {
		if result.Pages[i].Pattern == result.Pages[j].Pattern {
			return result.Pages[i].Source < result.Pages[j].Source
		}
		return result.Pages[i].Pattern < result.Pages[j].Pattern
	})
	sort.Slice(result.NotFoundScopes, func(i, j int) bool {
		left := PatternDepth(result.NotFoundScopes[i].Pattern)
		right := PatternDepth(result.NotFoundScopes[j].Pattern)
		if left == right {
			return result.NotFoundScopes[i].Pattern > result.NotFoundScopes[j].Pattern
		}
		return left > right
	})
}

func pageFromPath(root, path string) (Page, string, error) {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return Page{}, "", fmt.Errorf("relative path %s: %w", path, err)
	}

	slashRel := filepath.ToSlash(rel)
	dir := NormalizeDir(filepath.Dir(slashRel))
	base := filepath.Base(slashRel)
	name := strings.TrimSuffix(base, filepath.Ext(base))
	scopeRoutePath, scopePattern, scopeParams := buildRoute(dirParts(dir))

	switch name {
	case "not-found":
		return Page{Root: root, FilePath: path, Source: slashRel, Dir: dir, RoutePath: scopeRoutePath, Pattern: scopePattern, Params: scopeParams}, "not_found", nil
	case "error":
		return Page{Root: root, FilePath: path, Source: slashRel, Dir: dir, RoutePath: scopeRoutePath, Pattern: scopePattern, Params: scopeParams}, "error", nil
	case "layout":
		return Page{Root: root, FilePath: path, Source: slashRel, Dir: dir, RoutePath: scopeRoutePath, Pattern: scopePattern, Params: scopeParams}, "layout", nil
	}

	parts := strings.Split(strings.TrimSuffix(slashRel, filepath.Ext(slashRel)), "/")
	switch name {
	case "page":
		parts = parts[:len(parts)-1]
	case "index":
		parts = parts[:len(parts)-1]
	}

	routePath, pattern, params := buildRoute(parts)
	return Page{
		Root:      root,
		FilePath:  path,
		Source:    slashRel,
		Dir:       dir,
		RoutePath: routePath,
		Pattern:   pattern,
		Params:    params,
	}, "page", nil
}

func buildRoute(parts []string) (string, string, []string) {
	if len(parts) == 0 {
		return "/", "/", nil
	}

	routeSegments := make([]string, 0, len(parts))
	params := make([]string, 0, len(parts))
	for _, part := range parts {
		segment, param, include := routeSegment(part)
		if !include {
			continue
		}
		if param != "" {
			params = append(params, param)
		}
		routeSegments = append(routeSegments, segment)
	}

	if len(routeSegments) == 0 {
		return "/", "/", params
	}
	pattern := "/" + strings.Join(routeSegments, "/")
	return pattern, pattern, params
}

func routeSegment(part string) (segment string, param string, include bool) {
	if part == "" || isRouteGroupSegment(part) {
		return "", "", false
	}
	switch {
	// Legacy bracket syntax: [slug], [...path]
	case strings.HasPrefix(part, "[...") && strings.HasSuffix(part, "]"):
		name := strings.TrimSuffix(strings.TrimPrefix(part, "[..."), "]")
		return "{" + name + "...}", name, true
	case strings.HasPrefix(part, "[") && strings.HasSuffix(part, "]"):
		name := strings.TrimSuffix(strings.TrimPrefix(part, "["), "]")
		return "{" + name + "}", name, true
	// Underscore syntax: _slug, __path (catch-all)
	// Single underscore prefix = dynamic param, double = catch-all.
	// Go-compatible: valid package names, works with go mod tidy.
	case strings.HasPrefix(part, "__") && len(part) > 2:
		name := part[2:]
		return "{" + name + "...}", name, true
	case strings.HasPrefix(part, "_") && len(part) > 1 && part[1] != '_':
		name := part[1:]
		return "{" + name + "}", name, true
	default:
		return part, "", true
	}
}

var extensions = []string{".gsx", ".html"}

func fileKind(name string) (string, bool) {
	ext := filepath.Ext(name)
	if !slices.Contains(extensions, ext) {
		return "", false
	}
	switch strings.TrimSuffix(name, ext) {
	case "page", "index":
		return "page", true
	case "layout":
		return "layout", true
	case "not-found":
		return "not_found", true
	case "error":
		return "error", true
	default:
		return "", false
	}
}

func ensureDir(dirs map[string]*routeDir, rel string) *routeDir {
	rel = NormalizeDir(rel)
	if dir, ok := dirs[rel]; ok {
		return dir
	}
	dir := &routeDir{Rel: rel}
	dirs[rel] = dir
	return dir
}

// NormalizeDir returns a slash-separated directory relative to the route root,
// "" for the root itself.
func NormalizeDir(rel string) string {
	rel = filepath.ToSlash(filepath.Clean(rel))
	if rel == "." {
		return ""
	}
	return strings.TrimPrefix(rel, "./")
}

func dirParts(dir string) []string {
	dir = NormalizeDir(dir)
	if dir == "" {
		return nil
	}
	return strings.Split(dir, "/")
}

// ParentDirs lists the directories from the route root down to dir.
func ParentDirs(dir string) []string {
	dir = NormalizeDir(dir)
	if dir == "" {
		return []string{""}
	}
	parts := strings.Split(dir, "/")
	dirs := make([]string, 0, len(parts)+1)
	dirs = append(dirs, "")
	for i := range parts {
		dirs = append(dirs, strings.Join(parts[:i+1], "/"))
	}
	return dirs
}

func collectLayouts(dir string, dirs map[string]*routeDir) []string {
	layouts := []string{}
	for _, current := range ParentDirs(dir) {
		entry := dirs[current]
		if entry == nil || entry.Layout == "" {
			continue
		}
		layouts = append(layouts, entry.Layout)
	}
	return layouts
}

func nearestErrorPage(dir string, dirs map[string]*routeDir) *Page {
	for _, current := range slices.Backward(ParentDirs(dir)) {
		entry := dirs[current]
		if entry == nil || entry.Error == nil {
			continue
		}
		page := clonePageValue(*entry.Error)
		page.Layouts = collectLayouts(page.Dir, dirs)
		page.Config = collectConfig(page.Dir, dirs)
		return &page
	}
	return nil
}

func sortDirs(dirs map[string]*routeDir) []*routeDir {
	items := make([]*routeDir, 0, len(dirs))
	for _, dir := range dirs {
		items = append(items, dir)
	}
	sort.Slice(items, func(i, j int) bool {
		left := PatternDepth(dirPattern(items[i].Rel))
		right := PatternDepth(dirPattern(items[j].Rel))
		if left == right {
			return items[i].Rel < items[j].Rel
		}
		return left < right
	})
	return items
}

func dirPattern(dir string) string {
	_, pattern, _ := buildRoute(dirParts(dir))
	return pattern
}

// PatternDepth counts the path segments of a route pattern.
func PatternDepth(pattern string) int {
	pattern = strings.TrimSpace(pattern)
	if pattern == "" || pattern == "/" {
		return 0
	}
	segments := strings.Split(strings.Trim(pattern, "/"), "/")
	depth := 0
	for _, segment := range segments {
		if segment != "" {
			depth++
		}
	}
	return depth
}

func isRouteGroupSegment(part string) bool {
	return strings.HasPrefix(part, "(") && strings.HasSuffix(part, ")") && len(part) > 2
}

func clonePage(page Page) *Page {
	cp := clonePageValue(page)
	return &cp
}

func clonePageValue(page Page) Page {
	page.Params = append([]string(nil), page.Params...)
	page.Layouts = append([]string(nil), page.Layouts...)
	page.Config = page.Config.Clone()
	if page.ErrorPage != nil {
		clone := clonePageValue(*page.ErrorPage)
		page.ErrorPage = &clone
	}
	return page
}
