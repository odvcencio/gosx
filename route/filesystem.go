package route

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/action"
	"m31labs.dev/gosx/internal/fileroutes"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/server"
)

// FilePage describes a discovered file-based page route.
type FilePage struct {
	Root          string
	FilePath      string
	Source        string
	Dir           string
	RoutePath     string
	Pattern       string
	Params        []string
	Layouts       []string
	Config        FileRouteConfig
	ErrorPage     *FilePage
	cssAssets     *fileCSSAssets
	layoutModules []fileLayoutModule
}

// FileRoutes is the discovered result of scanning a file-based route tree.
type FileRoutes struct {
	Pages          []FilePage
	NotFound       *FilePage
	Error          *FilePage
	NotFoundScopes []FileRouteScope
}

// FileRouteScope describes a directory-scoped special page such as not-found.
type FileRouteScope struct {
	Dir       string
	RoutePath string
	Pattern   string
	Params    []string
	Page      FilePage
}

// FileRoutesOptions configures AddDir.
type FileRoutesOptions struct {
	// ExternalCSS is a local URL prefix for immutable sidecar stylesheet assets.
	// Empty keeps styles inline. Use a distinct, stable prefix for each AddDir
	// so exported pages also work after deployment moves.
	ExternalCSS string
	// ExternalCSSFilter selects pages using ExternalCSS; nil selects every page.
	ExternalCSSFilter func(FilePage) bool
	Render            FileRenderFunc
	Modules           *FileModuleRegistry
	DirModules        *DirModuleRegistry
	Middleware        []Middleware
	Layout            LayoutFunc
	ErrorHandler      ErrorHandler
}

// FileRenderFunc renders a discovered file page for a request.
type FileRenderFunc func(ctx *RouteContext, page FilePage) (gosx.Node, error)

type resolvedFilePage struct {
	page       FilePage
	module     FileModule
	dirModules []DirModule
	layout     LayoutFunc
}

type fileRouteRegistrar struct {
	router            *Router
	root              string
	opts              FileRoutesOptions
	renderFn          FileRenderFunc
	moduleRegistry    *FileModuleRegistry
	dirModuleRegistry *DirModuleRegistry
	layoutCache       map[string]LayoutFunc
	cssAssets         *fileCSSAssets
}

// ScanDir discovers file-based routes from a directory tree.
func ScanDir(root string) (FileRoutes, error) {
	found, err := fileroutes.Scan(root)
	if err != nil {
		return FileRoutes{}, err
	}
	routes := FileRoutes{
		Pages:    make([]FilePage, 0, len(found.Pages)),
		NotFound: scannedFilePagePointer(found.NotFound),
		Error:    scannedFilePagePointer(found.Error),
	}
	for _, page := range found.Pages {
		routes.Pages = append(routes.Pages, scannedFilePage(page))
	}
	for _, scope := range found.NotFoundScopes {
		routes.NotFoundScopes = append(routes.NotFoundScopes, FileRouteScope{
			Dir:       scope.Dir,
			RoutePath: scope.RoutePath,
			Pattern:   scope.Pattern,
			Params:    scope.Params,
			Page:      scannedFilePage(scope.Page),
		})
	}
	return routes, nil
}

func scannedFilePage(page fileroutes.Page) FilePage {
	return FilePage{
		Root:      page.Root,
		FilePath:  page.FilePath,
		Source:    page.Source,
		Dir:       page.Dir,
		RoutePath: page.RoutePath,
		Pattern:   page.Pattern,
		Params:    page.Params,
		Layouts:   page.Layouts,
		Config:    scannedFileRouteConfig(page.Config),
		ErrorPage: scannedFilePagePointer(page.ErrorPage),
	}
}

func scannedFilePagePointer(page *fileroutes.Page) *FilePage {
	if page == nil {
		return nil
	}
	converted := scannedFilePage(*page)
	return &converted
}

// AddDir scans a directory tree and registers its file-based routes.
func (r *Router) AddDir(root string, opts FileRoutesOptions) error {
	bundle, err := ScanDir(root)
	if err != nil {
		return err
	}
	registrar := newFileRouteRegistrar(r, root, opts)
	if opts.ExternalCSS != "" {
		if !strings.HasPrefix(opts.ExternalCSS, "/") || strings.ContainsAny(opts.ExternalCSS, "?#{}") {
			return fmt.Errorf("ExternalCSS must be a local URL path prefix")
		}
		registrar.cssAssets = newFileCSSAssets(opts.ExternalCSS)
		r.Handle(registrar.cssAssets.prefix+"{asset}", registrar.cssAssets)
	}
	if err := registrar.registerSpecialPages(bundle); err != nil {
		return err
	}
	routes, err := registrar.buildRoutes(bundle.Pages)
	if err != nil {
		return err
	}
	if r.filePageAliases == nil {
		r.filePageAliases = make(map[string]string)
	}
	// BuildChecked matches these only after canonical routing misses, keeping
	// slash aliases from conflicting with or taking precedence over catch-alls.
	for _, pageRoute := range routes {
		pagePath := patternPath(pageRoute.Pattern)
		if pagePath != "/" && !strings.HasSuffix(pagePath, "...}") {
			r.filePageAliases[pageRoute.Pattern] = "GET " + pagePath + "/{$}"
		}
	}
	r.Add(routes...)
	checkCompiledPages(bundle)
	// Remembered for Build/BuildChecked, which re-checks the registry at build
	// time rather than here: registration in the shared registry usually runs
	// from package init() blocks that execute before AddDir either way, but
	// checking at build time keeps the diagnostic tied to where a developer
	// actually observes the empty-data symptom.
	r.fileRouteDirs = append(r.fileRouteDirs, fileRouteDirSource{
		root:     root,
		registry: registrar.moduleRegistry,
		pages:    bundle.Pages,
	})
	return nil
}

func newFileRouteRegistrar(router *Router, root string, opts FileRoutesOptions) *fileRouteRegistrar {
	moduleRegistry := opts.Modules
	if moduleRegistry == nil {
		moduleRegistry = DefaultFileModuleRegistry()
	}
	dirModuleRegistry := opts.DirModules
	if dirModuleRegistry == nil {
		dirModuleRegistry = DefaultDirModuleRegistry()
	}
	return &fileRouteRegistrar{
		router:            router,
		root:              root,
		opts:              opts,
		renderFn:          opts.Render,
		moduleRegistry:    moduleRegistry,
		dirModuleRegistry: dirModuleRegistry,
		layoutCache:       make(map[string]LayoutFunc),
	}
}

func (r *fileRouteRegistrar) resolve(page FilePage) (resolvedFilePage, error) {
	page.cssAssets = r.cssAssets
	if r.opts.ExternalCSSFilter != nil && !r.opts.ExternalCSSFilter(page) {
		page.cssAssets = nil
	}
	if page.cssAssets != nil {
		// An exported page may request CSS before this process renders any page.
		addRouteFileCSSHead(&RouteContext{}, page)
	}
	module, _ := resolveFileModule(r.moduleRegistry, r.root, page)
	dirModules := resolveDirModules(r.dirModuleRegistry, r.root, page.Dir)
	page.layoutModules = resolvePageLayoutModules(r.moduleRegistry, r.root, page.Layouts)
	layout, err := loadFileLayoutChain(r.layoutCache, page.Layouts, r.opts.Layout, r.root, r.moduleRegistry)
	if err != nil {
		return resolvedFilePage{}, err
	}
	return resolvedFilePage{
		page:       page,
		module:     module,
		dirModules: dirModules,
		layout:     layout,
	}, nil
}

func (r *fileRouteRegistrar) setNotFound(page FilePage) error {
	resolved, err := r.resolve(page)
	if err != nil {
		return err
	}
	r.router.SetNotFound(func(ctx *RouteContext) gosx.Node {
		node, err := r.renderPrepared(ctx, resolved)
		if err != nil {
			log.Printf("[gosx] not-found page render error on %s: %v", resolved.page.FilePath, err)
			ctx.SetStatus(500)
			ctx.dropFailedPage()
			return defaultFileRouteError(err)
		}
		return node
	})
	r.router.notFoundLayout = resolved.layout
	return nil
}

func (r *fileRouteRegistrar) registerSpecialPages(bundle FileRoutes) error {
	if err := r.registerNotFound(bundle); err != nil {
		return err
	}
	return r.registerError(bundle)
}

func (r *fileRouteRegistrar) registerNotFound(bundle FileRoutes) error {
	if bundle.NotFound != nil {
		if err := r.setNotFound(*bundle.NotFound); err != nil {
			return err
		}
	}
	for _, scope := range bundle.NotFoundScopes {
		if err := r.addScopedNotFound(scope); err != nil {
			return err
		}
	}
	sortScopedNotFounds(r.router.notFoundScopes)
	return nil
}

func (r *fileRouteRegistrar) registerError(bundle FileRoutes) error {
	if bundle.Error == nil {
		return nil
	}
	return r.setError(*bundle.Error)
}

func sortScopedNotFounds(scopes []scopedNotFound) {
	sort.Slice(scopes, func(i, j int) bool {
		left := fileroutes.PatternDepth(scopes[i].pattern)
		right := fileroutes.PatternDepth(scopes[j].pattern)
		if left == right {
			return scopes[i].pattern > scopes[j].pattern
		}
		return left > right
	})
}

func (r *fileRouteRegistrar) addScopedNotFound(scope FileRouteScope) error {
	resolved, err := r.resolve(scope.Page)
	if err != nil {
		return err
	}
	r.router.notFoundScopes = append(r.router.notFoundScopes, scopedNotFound{
		pattern: scope.Pattern,
		layout:  resolved.layout,
		handler: func(ctx *RouteContext) gosx.Node {
			node, err := r.renderPrepared(ctx, resolved)
			if err != nil {
				log.Printf("[gosx] not-found page render error on %s: %v", resolved.page.FilePath, err)
				ctx.SetStatus(500)
				ctx.dropFailedPage()
				return defaultFileRouteError(err)
			}
			return node
		},
	})
	return nil
}

func (r *fileRouteRegistrar) buildRoutes(pages []FilePage) ([]Route, error) {
	routes := make([]Route, 0, len(pages))
	for _, page := range pages {
		route, err := r.buildRoute(page)
		if err != nil {
			return nil, err
		}
		routes = append(routes, route)
	}
	return routes, nil
}

func (r *fileRouteRegistrar) setError(page FilePage) error {
	resolved, err := r.resolve(page)
	if err != nil {
		return err
	}
	r.router.SetError(func(ctx *RouteContext, routeErr error) gosx.Node {
		if err := prepareFileRouteContext(ctx, resolved.page, resolved.module, resolved.dirModules); err != nil {
			if ctx != nil {
				ctx.SetStatus(500)
				ctx.dropFailedPage()
			}
			return defaultFileRouteError(err)
		}
		node, err := renderFilePage(ctx, resolved.page, resolved.module, r.renderFn)
		if err != nil {
			log.Printf("[gosx] error page render error on %s: %v", resolved.page.FilePath, err)
			ctx.dropFailedPage()
			return defaultFileRouteError(err)
		}
		return node
	})
	r.router.errorLayout = resolved.layout
	return nil
}

func (r *fileRouteRegistrar) buildRoute(page FilePage) (Route, error) {
	resolved, err := r.resolve(page)
	if err != nil {
		return Route{}, err
	}
	routeMiddleware := []Middleware{filePrerenderMiddleware(resolved.page, resolved.module)}
	routeMiddleware = append(routeMiddleware, r.opts.Middleware...)
	routeMiddleware = append(routeMiddleware, collectDirMiddleware(resolved.dirModules)...)
	errorHandler := r.opts.ErrorHandler
	if resolved.page.ErrorPage != nil {
		errorPage, err := r.resolve(cloneFilePageValue(*resolved.page.ErrorPage))
		if err != nil {
			return Route{}, err
		}
		errorHandler = func(ctx *RouteContext, routeErr error) gosx.Node {
			if err := prepareFileRouteContext(ctx, errorPage.page, errorPage.module, errorPage.dirModules); err != nil {
				if ctx != nil {
					ctx.SetStatus(500)
					ctx.dropFailedPage()
				}
				return defaultFileRouteError(err)
			}
			node, err := renderFilePage(ctx, errorPage.page, errorPage.module, r.renderFn)
			if err != nil {
				log.Printf("[gosx] error page render error on %s: %v", errorPage.page.FilePath, err)
				ctx.dropFailedPage()
				return defaultFileRouteError(err)
			}
			return node
		}
	}
	if len(resolved.module.Actions) > 0 {
		r.router.handleKind("action", filePageActionPattern(resolved.page.Pattern), buildFileActionHandler(resolved.page, resolved.module.Actions, resolved.module.MaxActionBodyBytes), routeMiddleware...)
	}
	return Route{
		Pattern:      resolved.page.Pattern,
		Layout:       wrapWithDefaultLayout(r.router, resolved.layout),
		Middleware:   routeMiddleware,
		ErrorHandler: errorHandler,
		DataLoader:   filePageDataLoader(resolved.page, resolved.module, resolved.dirModules),
		Handler: func(ctx *RouteContext) gosx.Node {
			node, err := renderFilePage(ctx, resolved.page, resolved.module, r.renderFn)
			if err != nil {
				log.Printf("[gosx] file page render error on %s: %v", resolved.page.FilePath, err)
				ctx.SetHandlerError(err)
				return gosx.Node{}
			}
			return node
		},
	}, nil
}

func (r *fileRouteRegistrar) renderPrepared(ctx *RouteContext, resolved resolvedFilePage) (gosx.Node, error) {
	if err := prepareFileRouteContext(ctx, resolved.page, resolved.module, resolved.dirModules); err != nil {
		return gosx.Node{}, err
	}
	return renderFilePage(ctx, resolved.page, resolved.module, r.renderFn)
}

// DefaultFileRenderer renders `.gsx` and `.html` page files directly.
func DefaultFileRenderer(ctx *RouteContext, page FilePage) (gosx.Node, error) {
	return renderFileNode(page.FilePath, fileRenderOptions{
		EvalEnv:       newFileRenderEnv(ctx, page),
		Scene3DStyles: fileAncestorScene3DStyles(page),
	})
}

func filePageRenderEnv(ctx *RouteContext, page FilePage, module FileModule) fileRenderEnv {
	env := newFileRenderEnv(ctx, page)
	if module.Bindings == nil {
		return env
	}
	return env.withBindings(module.Bindings(ctx, page, ctx.Data))
}

func prepareFileRouteContext(ctx *RouteContext, page FilePage, module FileModule, dirModules []DirModule) error {
	if err := applyFileRouteConfig(ctx, page.Config); err != nil {
		return err
	}
	// An error page can share its layout chain with the failed page. Start
	// again at the original outer scope so leaf props never flow backwards.
	if len(page.layoutModules) > 0 {
		if base, prepared := ctx.layoutParentProps[page.layoutModules[0].page.FilePath]; prepared {
			ctx.Data = base
			ctx.parentData = nil
			ctx.entryProps = nil
		}
	}
	if err := applyDirModules(ctx, page, dirModules); err != nil {
		return err
	}
	var forwarded any = ctx.Data
	var forwardedProps any = ctx.Data
	for i, lm := range page.layoutModules {
		if ctx != nil {
			if ctx.layoutParentProps == nil {
				ctx.layoutParentProps = make(map[string]any)
			}
			ctx.layoutParentProps[lm.page.FilePath] = forwardedProps
			if forwarded != nil {
				if pd := routeDataToMap(forwarded); pd != nil {
					ctx.parentData = pd
				}
			}
		}
		if lm.module.Load == nil {
			continue
		}
		// A successful loader can return nil. Only a missing key needs a load.
		loaded, prepared := ctx.layoutData[lm.page.FilePath]
		if !prepared {
			ctx.markLoad(page.layoutModules, i)
			var err error
			loaded, err = lm.module.Load(ctx, lm.page)
			if err != nil {
				return err
			}
			if ctx.layoutData == nil {
				ctx.layoutData = make(map[string]any)
			}
			ctx.layoutData[lm.page.FilePath] = loaded
		}
		if loaded != nil {
			forwarded = mergeRouteLoadData(forwarded, loaded)
			forwardedProps = forwardStrictStructProps(forwardedProps, loaded)
			if ctx != nil {
				if pd := routeDataToMap(forwarded); pd != nil {
					ctx.parentData = pd
				}
				ctx.Data = forwarded
			}
		}
	}
	ctx.markLoad(page.layoutModules, len(page.layoutModules))
	if module.Load != nil {
		data, err := module.Load(ctx, page)
		if err != nil {
			return err
		}
		ctx.Data = mergeRouteLoadData(forwarded, data)
		ctx.entryProps = forwardStrictStructProps(forwardedProps, data)
	} else if forwardedProps != nil {
		ctx.entryProps = forwardedProps
	}
	return nil
}

func renderFilePage(ctx *RouteContext, page FilePage, module FileModule, renderFn FileRenderFunc) (gosx.Node, error) {
	if ctx != nil {
		ctx.styled = styledFiles{root: page.Root, page: page.FilePath, layouts: page.Layouts, assets: page.cssAssets}
	}
	addRouteFileCSSHead(ctx, page)
	addFileMetadata(ctx, page.Layouts...)
	addFileMetadata(ctx, page.FilePath)
	if module.Metadata != nil {
		meta, err := module.Metadata(ctx, page, ctx.Data)
		if err != nil {
			return gosx.Node{}, err
		}
		ctx.SetMetadata(meta)
	}
	if module.Render != nil {
		return module.Render(ctx, page, ctx.Data)
	}
	if renderFn == nil {
		entryProps := ctx.entryProps
		if entryProps == nil {
			entryProps = ctx.Data
		}
		return renderFileNode(page.FilePath, fileRenderOptions{
			EvalEnv: filePageRenderEnv(ctx, page, module),
			// EntryProps threads this page's own Load return value (plus forwarded
			// parent layout Load props) to a strict Page/not-found/error entry
			// that declares props (gosx#248).
			EntryProps: entryProps,
		})
	}
	return renderFn(ctx, page)
}

func filePageDataLoader(page FilePage, module FileModule, dirModules []DirModule) DataLoader {
	return func(ctx *RouteContext) (any, error) {
		if err := prepareFileRouteContext(ctx, page, module, dirModules); err != nil {
			return nil, err
		}
		return ctx.Data, nil
	}
}

func hasComponent(prog *ir.Program, name string) bool {
	for _, component := range prog.Components {
		if component.Name == name {
			return true
		}
	}
	return false
}

func defaultFileRouteError(err error) gosx.Node {
	return gosx.El("main",
		gosx.El("h1", gosx.Text("Route Error")),
		gosx.El("p", gosx.Text("The server encountered an unexpected error.")),
	)
}

func filePageActionPattern(pattern string) string {
	pattern = strings.TrimSpace(pattern)
	if pattern == "" || pattern == "/" {
		return "POST /__actions/{__gosx_action}"
	}
	return "POST " + strings.TrimSuffix(pattern, "/") + "/__actions/{__gosx_action}"
}

func buildFileActionHandler(page FilePage, handlers FileActions, maxActionBodyBytes int64) http.Handler {
	handlers = cloneFileActions(handlers)
	pattern := filePageActionPattern(page.Pattern)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		server.MarkObservedRequest(r, "action", pattern)
		name := r.PathValue("__gosx_action")
		if name == "" {
			http.Error(w, "action name required", http.StatusBadRequest)
			return
		}
		handler, ok := handlers[name]
		if !ok {
			http.Error(w, fmt.Sprintf("action %q not found for %s", name, page.Source), http.StatusNotFound)
			return
		}
		action.ServeHandlerWithOptions(w, r, handler, action.ServeHandlerOptions{
			MaxBodyBytes: maxActionBodyBytes,
		})
	})
}

func cloneFilePageValue(page FilePage) FilePage {
	page.Params = append([]string(nil), page.Params...)
	page.Layouts = append([]string(nil), page.Layouts...)
	page.Config = cloneFileRouteConfig(page.Config)
	if page.ErrorPage != nil {
		clone := cloneFilePageValue(*page.ErrorPage)
		page.ErrorPage = &clone
	}
	return page
}

func loadFileLayoutChain(cache map[string]LayoutFunc, files []string, extra LayoutFunc, root string, registry *FileModuleRegistry) (LayoutFunc, error) {
	layouts := []LayoutFunc{}
	if extra != nil {
		layouts = append(layouts, extra)
	}
	for _, file := range files {
		layout, ok := cache[file]
		if !ok {
			loaded, err := loadBoundFileLayout(file, root, registry)
			if err != nil {
				return nil, err
			}
			cache[file] = loaded
			layout = loaded
		}
		layouts = append(layouts, layout)
	}
	return composeLayoutFuncs(layouts), nil
}

func loadBoundFileLayout(file, root string, registry *FileModuleRegistry) (LayoutFunc, error) {
	abs, err := filepath.Abs(file)
	if err != nil {
		return nil, fmt.Errorf("resolve %s: %w", file, err)
	}
	if _, err := os.Stat(abs); err != nil {
		return nil, fmt.Errorf("stat %s: %w", abs, err)
	}
	page := layoutFilePage(root, abs)
	module := resolveLayoutModule(registry, root, abs)
	return buildFileLayout(abs, page, module, FileLayoutOptions{}), nil
}

func composeLayoutFuncs(layouts []LayoutFunc) LayoutFunc {
	filtered := make([]LayoutFunc, 0, len(layouts))
	for _, layout := range layouts {
		if layout != nil {
			filtered = append(filtered, layout)
		}
	}
	if len(filtered) == 0 {
		return nil
	}
	return func(ctx *RouteContext, content gosx.Node) gosx.Node {
		return applyLayoutFuncs(filtered, ctx, content)
	}
}

func applyLayoutFuncs(layouts []LayoutFunc, ctx *RouteContext, content gosx.Node) gosx.Node {
	node := content
	for i := len(layouts) - 1; i >= 0; i-- {
		node = layouts[i](ctx, node)
	}
	return node
}

func wrapWithDefaultLayout(r *Router, layout LayoutFunc) LayoutFunc {
	if layout == nil {
		return nil
	}
	return func(ctx *RouteContext, content gosx.Node) gosx.Node {
		node := layout(ctx, content)
		if r.defaultLayout != nil {
			node = r.defaultLayout(ctx, node)
		}
		return node
	}
}
