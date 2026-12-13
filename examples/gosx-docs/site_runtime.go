package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"

	"m31labs.dev/gosx/buildmanifest"
	docsapp "m31labs.dev/gosx/examples/gosx-docs/app"
	demospages "m31labs.dev/gosx/examples/gosx-docs/app/demos"
	"m31labs.dev/gosx/server"
)

const siteAPIVersion = "1"

// isrBypassHeader is an internal dispatch signal understood by the GoSX ISR
// layer. Public requests must never be allowed to supply it themselves: doing
// so would turn every cached route into an attacker-controlled render bypass.
const isrBypassHeader = "X-GoSX-ISR-Revalidate"

type siteBuildInfo struct {
	Site             string `json:"site"`
	Status           string `json:"status"`
	APIVersion       string `json:"apiVersion"`
	Framework        string `json:"framework"`
	FrameworkVersion string `json:"frameworkVersion"`
	Revision         string `json:"revision"`
	BuiltAt          string `json:"builtAt,omitempty"`
	Runtime          string `json:"runtime"`
	PublicURL        string `json:"publicURL"`
}

type siteActionProbe struct {
	OK       bool   `json:"ok"`
	Revision string `json:"revision"`
}

func currentSiteBuildInfo() siteBuildInfo {
	build := docsapp.SiteBuildInfo()
	return siteBuildInfo{
		Site:             "gosx-docs",
		Status:           "ok",
		APIVersion:       siteAPIVersion,
		Framework:        "GoSX",
		FrameworkVersion: build["frameworkVersion"],
		Revision:         build["revision"],
		BuiltAt:          build["builtAt"],
		Runtime:          runtime.Version(),
		PublicURL:        build["publicURL"],
	}
}

func mountSiteDocuments(app *server.App, root string) {
	app.API("GET /api/site", func(ctx *server.Context) (any, error) {
		// Deployment identity must never be replayed from the previous rollout.
		ctx.NoStore()
		return currentSiteBuildInfo(), nil
	})
	app.API("POST /api/site/probe", func(ctx *server.Context) (any, error) {
		ctx.NoStore()
		return siteActionProbe{OK: true, Revision: currentSiteBuildInfo().Revision}, nil
	})
	app.Mount("GET /sitemap.xml", server.SitemapHandler(func(*http.Request) (string, error) {
		routes, err := publicSiteRoutes(root)
		if err != nil {
			return "", err
		}
		return buildSitemapXML(routes), nil
	}))
	app.Mount("GET /robots.txt", server.RobotsHandler(func(*http.Request) (string, error) {
		return "User-agent: *\nAllow: /\nSitemap: " + docsapp.PublicSiteURL("/sitemap.xml") + "\n", nil
	}))
}

func docsSecurityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Strip the wire form before any internal middleware can opt a trusted
		// route out of ISR. canonicalDocsIndex runs immediately after this layer
		// and adds the marker back only for the query-backed /docs index.
		r.Header.Del(isrBypassHeader)
		w.Header().Set("Content-Security-Policy", "base-uri 'self'; object-src 'none'; frame-ancestors 'self'; form-action 'self'")
		w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()")
		next.ServeHTTP(w, r)
	})
}

// canonicalDocsIndex keeps the query-backed documentation index dynamic even
// in a staged bundle. ISR intentionally canonicalizes exported pages to a
// trailing slash, but a cached /docs artifact cannot represent search queries.
// Bypassing ISR for this one route lets the file router render the query while
// every ordinary guide continues to use its immutable prerendered artifact.
func canonicalDocsIndex(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL == nil || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
			next.ServeHTTP(w, r)
			return
		}
		switch r.URL.Path {
		case "/docs/":
			target := "/docs"
			if r.URL.RawQuery != "" {
				target += "?" + r.URL.RawQuery
			}
			http.Redirect(w, r, target, http.StatusPermanentRedirect)
			return
		case "/docs":
			r = r.WithContext(server.WithISRBypass(r.Context()))
		}
		next.ServeHTTP(w, r)
	})
}

func configureProductionReadiness(app *server.App) {
	if strings.TrimSpace(os.Getenv("GOSX_DEV")) != "" {
		return
	}
	root := strings.TrimSpace(os.Getenv("GOSX_APP_ROOT"))
	if root == "" {
		return
	}
	var once sync.Once
	var readyErr error
	app.UseReadyCheck("build-assets", server.ReadyCheckFunc(func(context.Context) error {
		once.Do(func() {
			// The production root is an immutable image layer. Validate it once
			// instead of re-hashing every runtime artifact on each five-second
			// Kubernetes readiness probe.
			readyErr = verifyBuildAssets(root)
		})
		return readyErr
	}))
}

func verifyBuildAssets(root string) error {
	manifest, err := buildmanifest.Load(filepath.Join(root, "build.json"))
	if err != nil {
		return err
	}
	for _, asset := range buildAssetFiles(manifest) {
		cleanFile := filepath.Clean(asset.file)
		if cleanFile == "." || filepath.IsAbs(cleanFile) || cleanFile == ".." || strings.HasPrefix(cleanFile, ".."+string(filepath.Separator)) {
			return fmt.Errorf("build manifest contains unsafe %s asset path %q", asset.bucket, asset.file)
		}
		assetPath := filepath.Join(root, "assets", asset.bucket, cleanFile)
		info, statErr := os.Stat(assetPath)
		if statErr != nil {
			return fmt.Errorf("build asset %s/%s: %w", asset.bucket, asset.file, statErr)
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("build asset %s/%s is not a regular file", asset.bucket, asset.file)
		}
		if asset.size > 0 && info.Size() != asset.size {
			return fmt.Errorf("build asset %s/%s size %d does not match manifest %d", asset.bucket, asset.file, info.Size(), asset.size)
		}
		if asset.hash != "" {
			data, readErr := os.ReadFile(assetPath)
			if readErr != nil {
				return fmt.Errorf("read build asset %s/%s: %w", asset.bucket, asset.file, readErr)
			}
			digest := sha256.Sum256(data)
			actual := hex.EncodeToString(digest[:])
			expected := strings.ToLower(strings.TrimSpace(asset.hash))
			if len(expected) > len(actual) || actual[:len(expected)] != expected {
				return fmt.Errorf("build asset %s/%s hash does not match manifest", asset.bucket, asset.file)
			}
		}
	}
	if manifest.SceneAssets != nil && strings.TrimSpace(manifest.SceneAssets.File) != "" {
		if err := verifyRootBuildFile(root, manifest.SceneAssets.File); err != nil {
			return fmt.Errorf("scene asset manifest: %w", err)
		}
	}
	return nil
}

func verifyRootBuildFile(root, name string) error {
	cleanFile := filepath.Clean(strings.TrimSpace(name))
	if cleanFile == "." || filepath.IsAbs(cleanFile) || cleanFile == ".." || strings.HasPrefix(cleanFile, ".."+string(filepath.Separator)) {
		return fmt.Errorf("unsafe build path %q", name)
	}
	info, err := os.Stat(filepath.Join(root, cleanFile))
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", name)
	}
	return nil
}

type buildAssetRef struct {
	bucket string
	file   string
	hash   string
	size   int64
}

func buildAssetFiles(manifest *buildmanifest.Manifest) []buildAssetRef {
	if manifest == nil {
		return nil
	}
	refs := make([]buildAssetRef, 0, 24+len(manifest.Runtime.WASMVariants)+len(manifest.CSS)+len(manifest.Islands))
	add := func(bucket string, asset buildmanifest.HashedAsset) {
		if strings.TrimSpace(asset.File) != "" {
			refs = append(refs, buildAssetRef{bucket: bucket, file: asset.File, hash: asset.Hash, size: asset.Size})
		}
	}
	runtimeAssets := manifest.Runtime
	for _, asset := range []buildmanifest.HashedAsset{
		runtimeAssets.WASM, runtimeAssets.WASMIslands, runtimeAssets.WASMExec,
		runtimeAssets.StandardGoWASMExec, runtimeAssets.Bootstrap, runtimeAssets.BootstrapLite,
		runtimeAssets.BootstrapRuntime, runtimeAssets.BootstrapFeatureIslands,
		runtimeAssets.BootstrapFeatureEngines, runtimeAssets.BootstrapFeatureHubs,
		runtimeAssets.BootstrapFeatureControllers, runtimeAssets.BootstrapControllerInput, runtimeAssets.BootstrapFeatureTextlayout,
		runtimeAssets.BootstrapFeatureScene3D, runtimeAssets.BootstrapFeatureScene3DCommand,
		runtimeAssets.BootstrapFeatureScene3DExperience, runtimeAssets.BootstrapFeatureScene3DHydrate,
		runtimeAssets.BootstrapFeatureScene3DWebGPU, runtimeAssets.BootstrapFeatureScene3DWebGL,
		runtimeAssets.BootstrapFeatureScene3DGLTF, runtimeAssets.BootstrapFeatureScene3DAnimation,
		runtimeAssets.BootstrapFeatureScene3DCompute, runtimeAssets.BootstrapFeatureScene3DDecompress,
		runtimeAssets.BootstrapFeatureScene3DWalk, runtimeAssets.BootstrapFeatureScene3DModelPreparation,
		runtimeAssets.BootstrapFeatureScene3DZoom, runtimeAssets.BootstrapFeatureScene3DTimeline,
		runtimeAssets.BootstrapFeatureScene3DVessel, runtimeAssets.BootstrapFeatureScene3DOceanQuery,
		runtimeAssets.BootstrapFeatureScene3DHierarchy, runtimeAssets.BootstrapFeatureScene3DSelenaLighting,
		runtimeAssets.BootstrapFeatureScene3DDataTexture, runtimeAssets.BootstrapFeatureScene3DWarmup,
		runtimeAssets.BootstrapFeatureScene3DTextAtlas, runtimeAssets.BootstrapFeatureScene3DOceanFFT,
		runtimeAssets.BootstrapFeatureScene3DParticleBurst, runtimeAssets.BootstrapFeatureScene3DDepthFX,
		runtimeAssets.BootstrapFeatureScene3DPostFXWebGPU, runtimeAssets.BootstrapFeatureScene3DPostFXWebGL,
		runtimeAssets.BootstrapFeatureScene3DInstanceStream,
		runtimeAssets.Patch, runtimeAssets.VideoHLS, runtimeAssets.StripeBridge, runtimeAssets.Relay,
	} {
		add("runtime", asset)
	}
	for _, asset := range runtimeAssets.WASMVariants {
		add("runtime", asset.HashedAsset)
	}
	for _, asset := range runtimeAssets.Scripts {
		add("runtime", asset)
	}
	for _, asset := range runtimeAssets.Features {
		add("runtime", asset)
	}
	for _, asset := range manifest.GoWASM {
		add("go-wasm", asset)
	}
	for _, asset := range manifest.CSS {
		add("css", asset.HashedAsset)
	}
	for _, asset := range manifest.Islands {
		add("islands", asset.HashedAsset)
	}
	return refs
}

func publicSiteRoutes(root string) ([]string, error) {
	routes := []string{"/", "/demos", "/capabilities", "/performance", "/docs/routing/examples/hello-world"}
	routes = append(routes, docsapp.DocsCatalogRoutes()...)
	for _, demo := range demospages.Demos() {
		routes = append(routes, "/demos/"+demo.Slug)
	}
	seen := make(map[string]struct{}, len(routes))
	public := make([]string, 0, len(routes))
	for _, routePath := range routes {
		routePath = strings.TrimSpace(routePath)
		if routePath == "" || strings.HasPrefix(routePath, "/test/") {
			continue
		}
		routePath = path.Clean("/" + strings.TrimLeft(routePath, "/"))
		if routePath != "/" && routePath != "/docs" {
			prerendered, err := publicRouteIsPrerendered(root, routePath)
			if err != nil {
				return nil, err
			}
			if prerendered {
				routePath += "/"
			}
		}
		if _, ok := seen[routePath]; ok {
			continue
		}
		seen[routePath] = struct{}{}
		public = append(public, routePath)
	}
	sort.Strings(public)
	return public, nil
}

func publicRouteHasDynamicSource(root, routePath string) (bool, error) {
	parts := strings.Split(strings.Trim(routePath, "/"), "/")
	for i := range parts {
		parent := filepath.Join(root, "app", filepath.Join(parts[:i]...))
		entries, err := os.ReadDir(parent)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return false, fmt.Errorf("read route directory for %s: %w", routePath, err)
		}
		for _, entry := range entries {
			name := entry.Name()
			if !entry.IsDir() || len(name) < 3 || name[0] != '[' || name[len(name)-1] != ']' {
				continue
			}
			candidateParts := append(append([]string(nil), parts[:i]...), name)
			candidateParts = append(candidateParts, parts[i+1:]...)
			candidate := filepath.Join(root, "app", filepath.Join(candidateParts...), "page.gsx")
			if _, err := os.Stat(candidate); err == nil {
				return true, nil
			} else if !os.IsNotExist(err) {
				return false, fmt.Errorf("stat dynamic route source %s: %w", candidate, err)
			}
		}
	}
	return false, nil
}

func publicRouteIsPrerendered(root, routePath string) (bool, error) {
	parts := strings.Split(strings.Trim(routePath, "/"), "/")
	if len(parts) != 2 || (parts[0] != "docs" && parts[0] != "demos") {
		dynamic, err := publicRouteHasDynamicSource(root, routePath)
		if err != nil {
			return false, err
		}
		if dynamic {
			return false, nil
		}
		return true, nil
	}
	configPath := filepath.Join(root, "app", parts[0], parts[1], "route.config.json")
	body, err := os.ReadFile(configPath)
	if os.IsNotExist(err) {
		return true, nil
	}
	if err != nil {
		return false, fmt.Errorf("read route config for %s: %w", routePath, err)
	}
	var config struct {
		Prerender *bool `json:"prerender"`
	}
	if err := json.Unmarshal(body, &config); err != nil {
		return false, fmt.Errorf("decode route config for %s: %w", routePath, err)
	}
	return config.Prerender == nil || *config.Prerender, nil
}

type sitemapURLSet struct {
	XMLName xml.Name     `xml:"urlset"`
	XMLNS   string       `xml:"xmlns,attr"`
	URLs    []sitemapURL `xml:"url"`
}

type sitemapURL struct {
	Location string `xml:"loc"`
}

func buildSitemapXML(routes []string) string {
	set := sitemapURLSet{XMLNS: "http://www.sitemaps.org/schemas/sitemap/0.9"}
	for _, routePath := range routes {
		set.URLs = append(set.URLs, sitemapURL{Location: docsapp.PublicSiteRouteURL(routePath)})
	}
	data, err := xml.MarshalIndent(set, "", "  ")
	if err != nil {
		return ""
	}
	return xml.Header + string(data) + "\n"
}
