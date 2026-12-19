package dev

import (
	"fmt"
	"strings"
	"sync"

	"github.com/evanw/esbuild/pkg/api"
)

// Build only on a Studio request. Each named entry point has one cached
// bundle. The main UI loads in a single request, and exported previews can
// still import bridge.mjs independently. Request paths never enter the cache.
var studioModules = sync.OnceValue(func() map[string]func() ([]byte, error) {
	entries, err := sceneStudioFiles.ReadDir("studio_ui")
	if err != nil {
		panic(err)
	}
	modules := make(map[string]func() ([]byte, error))
	for _, entry := range entries {
		name := entry.Name()
		if stem, ok := strings.CutSuffix(name, ".mts"); ok {
			modules[stem+".mjs"] = sync.OnceValues(func() ([]byte, error) {
				return buildStudioModule(name)
			})
		}
	}
	return modules
})

// Resolve every dependency inside the explicit embed list. Never read the
// project directory, installed packages or the developer's tsconfig.
func buildStudioModule(entry string) ([]byte, error) {
	plugin := api.Plugin{Name: "studio", Setup: func(b api.PluginBuild) {
		b.OnResolve(api.OnResolveOptions{Filter: ".*"}, func(args api.OnResolveArgs) (api.OnResolveResult, error) {
			name := strings.TrimPrefix(args.Path, "./")
			if strings.ContainsAny(name, "/\\") || !strings.HasSuffix(name, ".mts") {
				return api.OnResolveResult{}, fmt.Errorf("unsupported Studio import %q", args.Path)
			}
			return api.OnResolveResult{Namespace: "studio", Path: name}, nil
		})
		b.OnLoad(api.OnLoadOptions{Filter: ".*", Namespace: "studio"}, func(args api.OnLoadArgs) (api.OnLoadResult, error) {
			body, err := sceneStudioFiles.ReadFile("studio_ui/" + args.Path)
			if err != nil {
				return api.OnLoadResult{}, err
			}
			src := string(body)
			return api.OnLoadResult{Contents: &src, Loader: api.LoaderTS}, nil
		})
	}}
	result := api.Build(api.BuildOptions{
		EntryPoints: []string{entry}, Plugins: []api.Plugin{plugin},
		Target: api.ES2022, Platform: api.PlatformBrowser, Format: api.FormatESModule,
		Bundle: true, TsconfigRaw: "{}", MinifyWhitespace: true, MinifySyntax: true,
		LogLevel: api.LogLevelSilent,
	})
	if len(result.Errors) > 0 {
		return nil, fmt.Errorf("compile Studio %s: %s", entry, result.Errors[0].Text)
	}
	if len(result.OutputFiles) != 1 {
		return nil, fmt.Errorf("expected one Studio bundle for %s", entry)
	}
	return result.OutputFiles[0].Contents, nil
}
