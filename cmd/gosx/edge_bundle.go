package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"

	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/internal/httpcompress"
	"m31labs.dev/gosx/internal/urlpath"
)

const (
	EdgeProviderCloudflare = "cloudflare"
	EdgeProviderFastly     = "fastly"
	EdgeProviderDeno       = "deno"
)

type EdgeSSRBundleOptions struct {
	Provider        string
	DistDir         string
	OriginEnv       string
	AssetsNamespace string
	Manifest        exportManifest
	BuiltServer     bool
	PrewarmRoutes   []string
	IslandChunks    []string
}

type EdgePrewarmedRoute struct {
	Path              string            `json:"path"`
	File              string            `json:"file,omitempty"`
	RevalidateSeconds int64             `json:"revalidateSeconds,omitempty"`
	Tags              []string          `json:"tags,omitempty"`
	CacheControl      string            `json:"cacheControl"`
	Prewarm           bool              `json:"prewarm"`
	PreloadAssets     []string          `json:"preloadAssets,omitempty"`
	Capabilities      routeCapabilities `json:"capabilities"`
}

type EdgePrewarmManifest struct {
	SchemaVersion     int                  `json:"schemaVersion"`
	Provider          string               `json:"provider"`
	BasePath          string               `json:"basePath,omitempty"`
	ManifestHash      string               `json:"manifestHash"`
	FallbackOriginEnv string               `json:"fallbackOriginEnv"`
	AssetsNamespace   string               `json:"assetsNamespace"`
	RuntimeAssets     []string             `json:"runtimeAssets,omitempty"`
	Routes            []EdgePrewarmedRoute `json:"routes"`
}

type EdgeSSRBundleResult struct {
	Provider        string              `json:"provider"`
	EntryFile       string              `json:"entryFile"`
	ConfigFile      string              `json:"configFile"`
	ManifestFile    string              `json:"manifestFile"`
	WorkerSource    string              `json:"-"`
	AdapterConfig   string              `json:"-"`
	PrewarmManifest EdgePrewarmManifest `json:"prewarmManifest"`
	Files           map[string]string   `json:"-"`
}

type deploymentDescriptor struct {
	Version         int                   `json:"version"`
	StaticDir       string                `json:"staticDir"`
	ServerEntry     string                `json:"serverEntry,omitempty"`
	EdgeEntry       string                `json:"edgeEntry"`
	RoutesManifest  string                `json:"routesManifest"`
	AssetsNamespace string                `json:"assetsNamespace"`
	OriginEnv       string                `json:"originEnv"`
	Compression     deploymentCompression `json:"compression"`
}

type deploymentCompression struct {
	Encodings    []string          `json:"encodings"`
	Suffixes     map[string]string `json:"suffixes"`
	Vary         string            `json:"vary"`
	MinimumBytes int               `json:"minimumBytes"`
}

func writeEdgeBundle(distDir string, manifest exportManifest, builtServer bool) error {
	edgeDir := filepath.Join(distDir, "edge")
	platformDir := filepath.Join(distDir, "platform")
	if err := os.MkdirAll(edgeDir, 0755); err != nil {
		return err
	}
	if err := os.MkdirAll(platformDir, 0755); err != nil {
		return err
	}

	if err := os.WriteFile(filepath.Join(edgeDir, "worker.js"), []byte(edgeWorkerSource(manifest, distDir)), 0644); err != nil {
		return err
	}

	descriptor := deploymentDescriptor{
		Version:         1,
		StaticDir:       "static",
		EdgeEntry:       filepath.ToSlash(filepath.Join("edge", "worker.js")),
		RoutesManifest:  "export.json",
		AssetsNamespace: "ASSETS",
		OriginEnv:       "GOSX_ORIGIN",
		Compression: deploymentCompression{
			Encodings:    []string{"br", "gzip"},
			Suffixes:     map[string]string{"br": ".br", "gzip": ".gz"},
			Vary:         "Accept-Encoding",
			MinimumBytes: httpcompress.MinimumSize,
		},
	}
	if builtServer {
		descriptor.ServerEntry = "run.sh"
	}
	data, err := json.MarshalIndent(descriptor, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal deployment descriptor: %w", err)
	}
	if err := os.WriteFile(filepath.Join(platformDir, "deployment.json"), data, 0644); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(platformDir, "vercel.json"), []byte(vercelConfigSource()), 0644); err != nil {
		return err
	}
	return nil
}

func edgeRuntimeFallbacks(manifest exportManifest, distDir string) map[string]string {
	const runtimeDir = "/gosx/assets/runtime"
	refs := manifest.AssetRefs
	if distDir != "" {
		// AssetRefs is in-memory only. Deploys reopened from export.json
		// must use the runtime files that are actually present in static/.
		dir := urlpath.URL(manifest.BasePath, runtimeDir)
		entries, _ := os.ReadDir(filepath.Join(distDir, "static", filepath.FromSlash(strings.TrimPrefix(dir, "/"))))
		refs = make([]string, 0, len(entries))
		for _, entry := range entries {
			if entry.Type().IsRegular() {
				refs = append(refs, path.Join(runtimeDir, entry.Name()))
			}
		}
	}
	fallbacks := make(map[string]string)
	for _, ref := range refs {
		asset, ok := runtimehost.LookupRuntimeAsset(ref)
		if !ok {
			continue
		}
		key := urlpath.URL(manifest.BasePath, path.Join(path.Dir(ref), asset.Name+".js"))
		if fallbacks[key] == "" || ref == asset.Path {
			fallbacks[key] = urlpath.URL(manifest.BasePath, ref)
		}
	}
	return fallbacks
}

func edgeWorkerSource(manifest exportManifest, distDir string) string {
	routes := make([]exportRoute, 0, len(manifest.Routes))
	for _, route := range manifest.Routes {
		route.Path = normalizeExportRoutePath(route.Path)
		route.File = filepath.ToSlash(strings.TrimSpace(route.File))
		routes = append(routes, route)
	}
	routesJSON, err := json.Marshal(routes)
	if err != nil {
		routesJSON = []byte("[]")
	}
	fallbacksJSON, _ := json.Marshal(edgeRuntimeFallbacks(manifest, distDir))

	return strings.Join([]string{
		"const GOSX_STATIC_ROUTES = new Map((" + string(routesJSON) + ").map((route) => [normalizePath(route.path), route]));",
		"const GOSX_STATIC_PREFIXES = [\"/assets/\", \"/gosx/\"];",
		"const GOSX_RUNTIME_FALLBACKS = new Map(Object.entries(" + string(fallbacksJSON) + "));",
		"",
		"function normalizePath(pathname) {",
		"  if (!pathname) return \"/\";",
		"  if (!pathname.startsWith(\"/\")) pathname = \"/\" + pathname;",
		"  if (pathname.length > 1 && pathname.endsWith(\"/\")) pathname = pathname.slice(0, -1);",
		"  return pathname || \"/\";",
		"}",
		"",
		"function isStaticAsset(pathname) {",
		"  return GOSX_STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix)) || /\\.[a-z0-9]+$/i.test(pathname);",
		"}",
		"",
		"function acceptsEncoding(header, encoding) {",
		"  let wildcard = encoding === \"identity\";",
		"  for (const part of (header || \"\").split(\",\")) {",
		"    const [name, ...params] = part.split(\";\");",
		"    const token = name.trim().toLowerCase();",
		"    if (token !== encoding && token !== \"*\") continue;",
		"    let allowed = true;",
		"    for (const param of params) {",
		"      const [key, value] = param.trim().split(\"=\");",
		"      if (key.trim().toLowerCase() !== \"q\") continue;",
		"      const q = Number(value);",
		"      allowed = Number.isFinite(q) && q > 0 && q <= 1;",
		"    }",
		"    if (token === encoding) return allowed;",
		"    wildcard = allowed;",
		"  }",
		"  return wildcard;",
		"}",
		"",
		"function varyAcceptEncoding(headers) {",
		"  const tokens = (headers.get(\"Vary\") || \"\").split(\",\").map((value) => value.trim().toLowerCase());",
		"  if (!tokens.includes(\"*\") && !tokens.includes(\"accept-encoding\")) headers.append(\"Vary\", \"Accept-Encoding\");",
		"}",
		"",
		"function isEncodedSidecar(response, encoding) {",
		"  if (!response || response.status !== 200) return false;",
		"  const declaredEncoding = response.headers.get(\"Content-Encoding\");",
		"  if (declaredEncoding !== null) return declaredEncoding === encoding;",
		"  // Asset routing can return an HTML SPA fallback with status 200.",
		"  // Unencoded sidecars must have a binary compression media type.",
		"  const type = (response.headers.get(\"Content-Type\") || \"\").split(\";\")[0].trim().toLowerCase();",
		"  return type === \"application/octet-stream\" || (encoding === \"br\"",
		"    ? [\"application/brotli\", \"application/x-brotli\"].includes(type)",
		"    : [\"application/gzip\", \"application/x-gzip\"].includes(type));",
		"}",
		"",
		"async function fetchStatic(request, assetPath, env) {",
		"  if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== \"function\") return null;",
		"  const url = new URL(request.url);",
		"  url.pathname = assetPath;",
		"  const sourceRequest = new Request(url.toString(), request);",
		"  sourceRequest.headers.set(\"Accept-Encoding\", \"identity\");",
		"  const response = await env.ASSETS.fetch(sourceRequest);",
		"  if (!response) return null;",
		"  const headers = new Headers(response.headers);",
		"  varyAcceptEncoding(headers);",
		"  const identity = async () => {",
		"    if (response.status === 200 && request.method === \"GET\" && !acceptsEncoding(accept, headers.get(\"Content-Encoding\") || \"identity\")) {",
		"      if (response.body) await response.body.cancel();",
		"      headers.delete(\"Content-Length\"); headers.delete(\"Content-Encoding\");",
		"      return new Response(null, {status: 406, headers, encodeBody: \"manual\"});",
		"    }",
		"    return new Response(response.body, { status: response.status, statusText: response.statusText, headers, encodeBody: \"manual\" });",
		"  };",
		"  const accept = request.headers.get(\"Accept-Encoding\");",
		"  if (response.status === 304 && (acceptsEncoding(accept, \"br\") || acceptsEncoding(accept, \"gzip\"))) {",
		"    const etag = headers.get(\"ETag\");",
		"    if (etag && !etag.startsWith(\"W/\")) headers.set(\"ETag\", \"W/\" + etag);",
		"  }",
		"  const length = headers.get(\"Content-Length\");",
		"  if (request.method !== \"GET\" || request.headers.has(\"Range\") ||",
		"      (request.headers.get(\"Upgrade\") || \"\").toLowerCase() === \"websocket\" ||",
		"      response.status !== 200 || headers.has(\"Content-Encoding\") ||",
		"      (acceptsEncoding(accept, \"identity\") && length !== null && Number(length) < 1024)) return identity();",
		"  for (const [encoding, suffix] of [[\"br\", \".br\"], [\"gzip\", \".gz\"]]) {",
		"    if (!acceptsEncoding(accept, encoding)) continue;",
		"    const variantURL = new URL(url);",
		"    variantURL.pathname += suffix;",
		"    const variantRequest = new Request(variantURL.toString(), sourceRequest);",
		"    for (const name of [\"If-None-Match\", \"If-Modified-Since\", \"If-Match\", \"If-Unmodified-Since\"]) variantRequest.headers.delete(name);",
		"    const variant = await env.ASSETS.fetch(variantRequest);",
		"    if (!isEncodedSidecar(variant, encoding)) {",
		"      if (variant && variant.body) await variant.body.cancel();",
		"      continue;",
		"    }",
		"    headers.set(\"Content-Encoding\", encoding);",
		"    headers.delete(\"Content-Length\");",
		"    if (variant.headers.has(\"Content-Length\")) headers.set(\"Content-Length\", variant.headers.get(\"Content-Length\"));",
		"    const etag = headers.get(\"ETag\");",
		"    if (etag && !etag.startsWith(\"W/\")) headers.set(\"ETag\", \"W/\" + etag);",
		"    if (response.body) await response.body.cancel();",
		"    return new Response(variant.body, { status: 200, headers, encodeBody: \"manual\" });",
		"  }",
		"  return identity();",
		"}",
		"",
		"function sharedPageResponse(response, route) {",
		"  const headers = new Headers(response.headers);",
		"  if (headers.has(\"Set-Cookie\") || /(?:^|,)\\s*(private|no-store|no-cache)\\b/i.test(headers.get(\"Cache-Control\") || \"\")) return null;",
		"  const seconds = route && route.revalidateSeconds;",
		"  headers.set(\"Cache-Control\", seconds > 0 ? \"public, max-age=0, stale-while-revalidate=\" + seconds : \"public, max-age=0, must-revalidate\");",
		"  const vary = new Set((headers.get(\"Vary\") || \"\").split(\",\").map((field) => field.trim()).filter(Boolean));",
		"  vary.add(\"Cookie\");",
		"  vary.add(\"Authorization\");",
		"  headers.set(\"Vary\", Array.from(vary).join(\", \"));",
		"  return new Response(response.body, { status: response.status, statusText: response.statusText, headers, encodeBody: \"manual\" });",
		"}",
		"",
		"function edgeProxyRequest(request, origin) {",
		"  const url = new URL(request.url);",
		"  const upstream = new URL(origin);",
		"  upstream.pathname = url.pathname;",
		"  upstream.search = url.search;",
		"  const init = {",
		"    method: request.method,",
		"    headers: new Headers(request.headers),",
		"    redirect: \"manual\",",
		"  };",
		"  if (request.method !== \"GET\" && request.method !== \"HEAD\") {",
		"    init.body = request.body;",
		"  }",
		"  init.headers.set(\"x-gosx-edge\", \"1\");",
		"  return new Request(upstream.toString(), init);",
		"}",
		"",
		"export default {",
		"  async fetch(request, env) {",
		"    const url = new URL(request.url);",
		"    const pathname = normalizePath(url.pathname);",
		"    const hasState = request.headers.has(\"Cookie\") || request.headers.has(\"Authorization\");",
		"",
		"    if (request.method === \"GET\" || request.method === \"HEAD\") {",
		"      const routeAsset = GOSX_STATIC_ROUTES.get(pathname);",
		"      if (routeAsset && !hasState) {",
		"        const response = await fetchStatic(request, \"/\" + routeAsset.file, env);",
		"        if (response) {",
		"          const page = sharedPageResponse(response, routeAsset);",
		"          if (page) return page;",
		"        }",
		"      }",
		"      if (!routeAsset && isStaticAsset(pathname) && (!hasState || !/\\.html$/i.test(pathname))) {",
		"        let response = await fetchStatic(request, url.pathname, env);",
		"        const fallback = /\\.[0-9a-f]{64}\\.js$/i.test(url.pathname) && GOSX_RUNTIME_FALLBACKS.get(url.pathname.replace(/\\.[0-9a-f]{64}\\.js$/i, \".js\"));",
		"        if (response && response.status === 404 && fallback && fallback !== url.pathname) {",
		"          if (response.body) await response.body.cancel();",
		"          response = await fetchStatic(request, fallback, env);",
		"          if (response) {",
		"            const headers = new Headers(response.headers);",
		"            headers.set(\"Cache-Control\", \"no-cache\");",
		"            response = new Response(response.body, {status: response.status, statusText: response.statusText, headers, encodeBody: \"manual\"});",
		"          }",
		"        }",
		"        if (response) {",
		"          const asset = /\\.html$/i.test(pathname) ? sharedPageResponse(response, null) : response;",
		"          if (asset) return asset;",
		"        }",
		"      }",
		"    }",
		"",
		"    const origin = (env && (env.GOSX_ORIGIN || env.ORIGIN)) || \"\";",
		"    if (!origin) {",
		"      return new Response(\"Missing GOSX_ORIGIN for GoSX edge fallback.\", { status: 502 });",
		"    }",
		"    return fetch(edgeProxyRequest(request, origin));",
		"  },",
		"};",
		"",
	}, "\n")
}

// vercelSidecarMedia lists the file types whose .br and .gz sidecars the
// production build writes (text types, plus the runtime WASM).
var vercelSidecarMedia = []struct{ ext, contentType string }{
	{"html", "text/html; charset=utf-8"},
	{"css", "text/css; charset=utf-8"},
	{"js", "application/javascript; charset=utf-8"},
	{"mjs", "application/javascript; charset=utf-8"},
	{"json", "application/json; charset=utf-8"},
	{"map", "application/json; charset=utf-8"},
	{"webmanifest", "application/manifest+json; charset=utf-8"},
	{"xml", "application/xml; charset=utf-8"},
	{"svg", "image/svg+xml"},
	{"txt", "text/plain; charset=utf-8"},
	{"wasm", "application/wasm"},
}

func vercelConfigSource() string {
	type header struct {
		Key   string `json:"key"`
		Value string `json:"value"`
	}
	type rule struct {
		Source  string   `json:"source"`
		Headers []header `json:"headers"`
	}
	rules := []rule{
		{"/assets/(.*)", []header{{"Cache-Control", "public, max-age=31536000, immutable"}}},
		{"/gosx/(.*)", []header{{"Cache-Control", "public, max-age=31536000, immutable"}}},
		{"/(.*)", []header{{"Vary", "Accept-Encoding"}}},
	}
	// Content-Encoding is declared only for sidecars of the media types the
	// build precompresses. A standalone archive such as /downloads/app.tar.gz
	// must keep its bytes: a blanket "/(.*).gz" rule would make browsers
	// decode it on download.
	for _, variant := range []struct{ encoding, suffix string }{{"br", ".br"}, {"gzip", ".gz"}} {
		for _, media := range vercelSidecarMedia {
			rules = append(rules, rule{"/(.*)." + media.ext + variant.suffix, []header{
				{"Content-Encoding", variant.encoding},
				{"Content-Type", media.contentType},
			}})
		}
	}
	config := struct {
		Schema        string `json:"$schema"`
		CleanURLs     bool   `json:"cleanUrls"`
		TrailingSlash bool   `json:"trailingSlash"`
		Headers       []rule `json:"headers"`
	}{"https://openapi.vercel.sh/vercel.json", true, false, rules}
	data, _ := json.MarshalIndent(config, "", "  ")
	return string(data) + "\n"
}

func normalizeExportRoutePath(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "/"
	}
	if !strings.HasPrefix(value, "/") {
		value = "/" + value
	}
	if len(value) > 1 && strings.HasSuffix(value, "/") {
		value = strings.TrimRight(value, "/")
	}
	return value
}

func normalizeEdgeProvider(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "cloudflare", "cloudflare-workers", "workers":
		return EdgeProviderCloudflare, nil
	case "fastly", "fastly-compute", "compute":
		return EdgeProviderFastly, nil
	case "deno", "deno-deploy":
		return EdgeProviderDeno, nil
	default:
		return "", fmt.Errorf("edge bundle: unsupported provider %q (want cloudflare, fastly, or deno)", raw)
	}
}

// BuildEdgeSSRBundle plans and generates an AOT Edge SSR worker adapter,
// provider configuration, and deterministic pre-warmed route manifest for
// Cloudflare Workers, Fastly Compute, or Deno Deploy.
func BuildEdgeSSRBundle(opts EdgeSSRBundleOptions) (EdgeSSRBundleResult, error) {
	provider, err := normalizeEdgeProvider(opts.Provider)
	if err != nil {
		return EdgeSSRBundleResult{}, err
	}
	originEnv := strings.TrimSpace(opts.OriginEnv)
	if originEnv == "" {
		originEnv = "GOSX_ORIGIN"
	}
	assetsNS := strings.TrimSpace(opts.AssetsNamespace)
	if assetsNS == "" {
		assetsNS = "ASSETS"
	}

	prewarmManifest, normalizedManifest, err := buildEdgePrewarmManifest(provider, originEnv, assetsNS, opts)
	if err != nil {
		return EdgeSSRBundleResult{}, err
	}
	prewarmJSONBytes, err := json.MarshalIndent(prewarmManifest, "", "  ")
	if err != nil {
		return EdgeSSRBundleResult{}, fmt.Errorf("marshal prewarm route manifest: %w", err)
	}
	prewarmJSON := string(prewarmJSONBytes) + "\n"

	coreWorker := edgeWorkerSourceWithPrewarm(normalizedManifest, prewarmManifest, opts.DistDir)
	manifestFile := filepath.ToSlash(filepath.Join("edge", "prewarm-routes.json"))

	var entryFile, configFile, workerSource, adapterConfig string
	switch provider {
	case EdgeProviderCloudflare:
		entryFile = filepath.ToSlash(filepath.Join("edge", "worker.js"))
		configFile = filepath.ToSlash(filepath.Join("platform", "wrangler.toml"))
		workerSource = cloudflareEdgeWorkerAdapter(coreWorker, originEnv, assetsNS)
		adapterConfig = cloudflareWranglerConfig(originEnv, assetsNS, opts.Manifest.BasePath)
	case EdgeProviderFastly:
		entryFile = filepath.ToSlash(filepath.Join("edge", "fastly-compute.js"))
		configFile = filepath.ToSlash(filepath.Join("platform", "fastly.toml"))
		workerSource = fastlyComputeEdgeAdapter(coreWorker, originEnv, assetsNS)
		adapterConfig = fastlyComputeConfig(originEnv)
	case EdgeProviderDeno:
		entryFile = filepath.ToSlash(filepath.Join("edge", "deno-deploy.js"))
		configFile = filepath.ToSlash(filepath.Join("platform", "deno.json"))
		workerSource = denoDeployEdgeAdapter(coreWorker, originEnv, assetsNS)
		adapterConfig = denoDeployConfig(entryFile)
	}

	files := map[string]string{
		entryFile:    workerSource,
		configFile:   adapterConfig,
		manifestFile: prewarmJSON,
	}

	result := EdgeSSRBundleResult{
		Provider:        provider,
		EntryFile:       entryFile,
		ConfigFile:      configFile,
		ManifestFile:    manifestFile,
		WorkerSource:    workerSource,
		AdapterConfig:   adapterConfig,
		PrewarmManifest: prewarmManifest,
		Files:           files,
	}

	if distDir := strings.TrimSpace(opts.DistDir); distDir != "" {
		if err := writeEdgeBundle(distDir, normalizedManifest, opts.BuiltServer); err != nil {
			return EdgeSSRBundleResult{}, err
		}
		if err := writeEdgeSSRBundleFiles(distDir, files); err != nil {
			return EdgeSSRBundleResult{}, err
		}
	}

	return result, nil
}

func writeEdgeSSRBundleFiles(distDir string, files map[string]string) error {
	paths := make([]string, 0, len(files))
	for rel := range files {
		paths = append(paths, rel)
	}
	sort.Strings(paths)
	for _, rel := range paths {
		if !safeDeploymentPath(rel) {
			return fmt.Errorf("edge bundle: invalid output path %q", rel)
		}
		target := filepath.Join(distDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			return err
		}
		if err := os.WriteFile(target, []byte(files[rel]), 0644); err != nil {
			return err
		}
	}
	return nil
}

func buildEdgePrewarmManifest(provider, originEnv, assetsNS string, opts EdgeSSRBundleOptions) (EdgePrewarmManifest, exportManifest, error) {
	runtimeSet := make(map[string]struct{})
	for _, ref := range opts.Manifest.AssetRefs {
		if trimmed := strings.TrimSpace(ref); trimmed != "" {
			runtimeSet[trimmed] = struct{}{}
		}
	}
	for _, chunk := range opts.IslandChunks {
		if trimmed := strings.TrimSpace(chunk); trimmed != "" {
			runtimeSet[trimmed] = struct{}{}
		}
	}
	if runtimehost.NavigationRuntimePath != "" {
		runtimeSet[runtimehost.NavigationRuntimePath] = struct{}{}
	}
	runtimeAssets := make([]string, 0, len(runtimeSet))
	for asset := range runtimeSet {
		runtimeAssets = append(runtimeAssets, asset)
	}
	sort.Strings(runtimeAssets)

	byPath := make(map[string]EdgePrewarmedRoute)
	normalizedRoutes := make([]exportRoute, 0, len(opts.Manifest.Routes))
	for _, route := range opts.Manifest.Routes {
		normPath := normalizeExportRoutePath(route.Path)
		file := filepath.ToSlash(strings.TrimSpace(route.File))
		if file != "" && !safeDeploymentPath(file) {
			return EdgePrewarmManifest{}, exportManifest{}, fmt.Errorf("edge bundle: invalid static route file %q", route.File)
		}
		route.Path = normPath
		route.File = file
		normalizedRoutes = append(normalizedRoutes, route)

		cacheControl := "public, max-age=0, must-revalidate"
		if route.RevalidateSeconds > 0 {
			cacheControl = "public, max-age=0, stale-while-revalidate=" + strconv.FormatInt(route.RevalidateSeconds, 10)
		}
		tags := slices.Clone(route.Tags)
		sort.Strings(tags)
		byPath[normPath] = EdgePrewarmedRoute{
			Path:              normPath,
			File:              file,
			RevalidateSeconds: route.RevalidateSeconds,
			Tags:              tags,
			CacheControl:      cacheControl,
			Prewarm:           true,
			PreloadAssets:     slices.Clone(runtimeAssets),
			Capabilities:      route.Capabilities,
		}
	}
	for _, extra := range opts.PrewarmRoutes {
		normPath := normalizeExportRoutePath(extra)
		if _, exists := byPath[normPath]; exists {
			continue
		}
		file := "index.html"
		if normPath != "/" {
			file = strings.TrimPrefix(normPath, "/") + "/index.html"
		}
		byPath[normPath] = EdgePrewarmedRoute{
			Path:          normPath,
			File:          file,
			CacheControl:  "public, max-age=0, must-revalidate",
			Prewarm:       true,
			PreloadAssets: slices.Clone(runtimeAssets),
		}
		normalizedRoutes = append(normalizedRoutes, exportRoute{Path: normPath, File: file})
	}

	sort.Slice(normalizedRoutes, func(i, j int) bool { return normalizedRoutes[i].Path < normalizedRoutes[j].Path })
	routes := make([]EdgePrewarmedRoute, 0, len(byPath))
	for _, route := range byPath {
		routes = append(routes, route)
	}
	sort.Slice(routes, func(i, j int) bool { return routes[i].Path < routes[j].Path })

	normalizedManifest := opts.Manifest
	normalizedManifest.Routes = normalizedRoutes

	manifest := EdgePrewarmManifest{
		SchemaVersion:     1,
		Provider:          provider,
		BasePath:          strings.TrimSpace(opts.Manifest.BasePath),
		FallbackOriginEnv: originEnv,
		AssetsNamespace:   assetsNS,
		RuntimeAssets:     runtimeAssets,
		Routes:            routes,
	}
	manifest.ManifestHash = computeEdgePrewarmManifestHash(manifest)
	return manifest, normalizedManifest, nil
}

func computeEdgePrewarmManifestHash(manifest EdgePrewarmManifest) string {
	copyManifest := manifest
	copyManifest.ManifestHash = ""
	raw, _ := json.Marshal(copyManifest)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])[:16]
}

func edgeWorkerSourceWithPrewarm(manifest exportManifest, prewarm EdgePrewarmManifest, distDir string) string {
	base := edgeWorkerSource(manifest, distDir)
	prewarmJSON, err := json.Marshal(prewarm)
	if err != nil {
		prewarmJSON = []byte("{}")
	}
	header := "export const GOSX_EDGE_PREWARM_MANIFEST = " + string(prewarmJSON) + ";\n"
	return header + base
}

func cloudflareEdgeWorkerAdapter(coreWorker, originEnv, assetsNS string) string {
	// edgeWorkerSource already emits `export default { async fetch(request, env) ... }`.
	// Wrap cleanly so Cloudflare Workers receives env[assetsNS] and env[originEnv]
	// plus prewarm route inspection helper.
	coreModule := strings.Replace(coreWorker, "export default {", "const gosxEdgeCore = {", 1)
	return strings.Join([]string{
		coreModule,
		"export function getPrewarmedRoute(pathname) {",
		"  return GOSX_STATIC_ROUTES.get(normalizePath(pathname)) || null;",
		"}",
		"",
		"export default {",
		"  async fetch(request, env, ctx) {",
		"    const boundEnv = Object.assign({}, env || {}, {",
		"      GOSX_ORIGIN: (env && (env[" + strconv.Quote(originEnv) + "] || env.GOSX_ORIGIN || env.ORIGIN)) || \"\",",
		"      ASSETS: env && (env[" + strconv.Quote(assetsNS) + "] || env.ASSETS),",
		"    });",
		"    const response = await gosxEdgeCore.fetch(request, boundEnv, ctx);",
		"    if (ctx && typeof ctx.waitUntil === \"function\" && response && response.headers) {",
		"      const cc = response.headers.get(\"Cache-Control\") || \"\";",
		"      if (cc.includes(\"stale-while-revalidate\")) {",
		"        ctx.waitUntil(Promise.resolve());",
		"      }",
		"    }",
		"    return response;",
		"  },",
		"};",
		"",
	}, "\n")
}

func fastlyComputeEdgeAdapter(coreWorker, originEnv, assetsNS string) string {
	coreModule := strings.Replace(coreWorker, "export default {", "const gosxEdgeCore = {", 1)
	return strings.Join([]string{
		coreModule,
		"export async function handleFastlyRequest(request, runtimeEnv) {",
		"  const env = runtimeEnv || {};",
		"  const origin = env[" + strconv.Quote(originEnv) + "] || env.GOSX_ORIGIN || \"\";",
		"  const assets = env[" + strconv.Quote(assetsNS) + "] || env.ASSETS;",
		"  return gosxEdgeCore.fetch(request, { GOSX_ORIGIN: origin, ASSETS: assets });",
		"}",
		"",
		"if (typeof addEventListener === \"function\") {",
		"  addEventListener(\"fetch\", (event) => {",
		"    const env = (typeof fastly !== \"undefined\" && fastly && fastly.env) ? fastly.env : {};",
		"    event.respondWith(handleFastlyRequest(event.request, env));",
		"  });",
		"}",
		"",
		"export default { fetch: handleFastlyRequest };",
		"",
	}, "\n")
}

func denoDeployEdgeAdapter(coreWorker, originEnv, assetsNS string) string {
	coreModule := strings.Replace(coreWorker, "export default {", "const gosxEdgeCore = {", 1)
	return strings.Join([]string{
		coreModule,
		"export async function handleDenoRequest(request, runtimeEnv) {",
		"  const denoEnv = (typeof Deno !== \"undefined\" && Deno && Deno.env && typeof Deno.env.get === \"function\")",
		"    ? Deno.env.get(" + strconv.Quote(originEnv) + ") || Deno.env.get(\"GOSX_ORIGIN\") || \"\"",
		"    : \"\";",
		"  const env = runtimeEnv || {};",
		"  const origin = env[" + strconv.Quote(originEnv) + "] || env.GOSX_ORIGIN || denoEnv;",
		"  const assets = env[" + strconv.Quote(assetsNS) + "] || env.ASSETS;",
		"  return gosxEdgeCore.fetch(request, { GOSX_ORIGIN: origin, ASSETS: assets });",
		"}",
		"",
		"if (typeof Deno !== \"undefined\" && Deno && typeof Deno.serve === \"function\") {",
		"  Deno.serve((request) => handleDenoRequest(request));",
		"}",
		"",
		"export default { fetch: handleDenoRequest };",
		"",
	}, "\n")
}

func cloudflareWranglerConfig(originEnv, assetsNS, basePath string) string {
	lines := []string{
		"name = \"gosx-edge-app\"",
		"main = \"../edge/worker.js\"",
		"compatibility_date = \"2025-01-01\"",
		"",
		"[assets]",
		"directory = \"../static\"",
		"binding = " + strconv.Quote(assetsNS),
		"",
		"[vars]",
		originEnv + " = \"\"",
	}
	if strings.TrimSpace(basePath) != "" {
		lines = append(lines, "GOSX_BASE_PATH = "+strconv.Quote(strings.TrimSpace(basePath)))
	}
	return strings.Join(lines, "\n") + "\n"
}

func fastlyComputeConfig(originEnv string) string {
	return strings.Join([]string{
		"manifest_version = 3",
		"name = \"gosx-edge-app\"",
		"language = \"javascript\"",
		"",
		"[scripts]",
		"build = \"npx @fastly/js-compute ../edge/fastly-compute.js\"",
		"",
		"[local_server]",
		"  [local_server.backends." + originEnv + "]",
		"    url = \"http://127.0.0.1:8080\"",
		"",
	}, "\n")
}

func denoDeployConfig(entryFile string) string {
	config := struct {
		Tasks map[string]string `json:"tasks"`
		Entry string            `json:"entry"`
	}{
		Tasks: map[string]string{
			"start": "deno run --allow-net --allow-env --allow-read ../" + entryFile,
		},
		Entry: "../" + entryFile,
	}
	data, _ := json.MarshalIndent(config, "", "  ")
	return string(data) + "\n"
}
