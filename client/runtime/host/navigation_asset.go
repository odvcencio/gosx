package host

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"fmt"
	"html"
	"slices"
	"strings"
)

// NavigationRuntime is the generated standalone navigation host. Its readable
// sources are listed in cmd/buildbootstrap. Regenerate
// the runtime and compressed sidecars with go generate ./client/runtime/host;
// make test-js checks their freshness and behavior.
//
//go:generate go run -C ../../../cmd/buildbootstrap -tags "grammar_subset grammar_subset_typescript" .
//go:embed navigation-runtime.min.js
var NavigationRuntime string

// NavigationRuntimeGzip is the build-time gzip representation.
//
//go:embed navigation-runtime.min.js.gz
var NavigationRuntimeGzip []byte

// NavigationRuntimeBrotli is the build-time Brotli representation.
//
//go:embed navigation-runtime.min.js.br
var NavigationRuntimeBrotli []byte

// NavigationRuntimeAssetHash recognizes a navigation asset URL path, including
// older versions. The full digest binds exported evidence to the URL's bytes.
func NavigationRuntimeAssetHash(assetPath string) (string, bool) {
	return runtimeAssetHash(assetPath, "navigation")
}

func runtimeAssetHash(assetPath, name string) (string, bool) {
	hash, ok := strings.CutPrefix(assetPath, runtimeAssetPrefix+name+".")
	if !ok {
		return "", false
	}
	hash, ok = strings.CutSuffix(hash, ".js")
	if !ok || len(hash) != sha256.Size*2 {
		return "", false
	}
	if _, err := hex.DecodeString(hash); err != nil {
		return "", false
	}
	return strings.ToLower(hash), true
}

const runtimeAssetPrefix = "/gosx/assets/runtime/"

// RuntimeAsset is an embedded classic script and its precompressed bytes.
type RuntimeAsset struct {
	Name   string
	Path   string
	Source []byte
	Gzip   []byte
	Brotli []byte
}

// DependencyNames returns the embedded scripts that must run before this asset.
func (asset RuntimeAsset) DependencyNames() []string {
	switch asset.Name {
	case "navigation-managed", "navigation-loader", "islands-managed", "patch-managed", "relay-managed":
		return []string{"host-compat"}
	case "navigation-cues", "navigation-countdown", "navigation-reorder", "navigation-transfer":
		return []string{"navigation-managed"}
	default:
		return nil
	}
}

//go:embed host-compat.js* navigation-*.js* islands-managed.js* patch-managed.js* relay-managed.js*
var managedAssetsFS embed.FS

func embeddedRuntimeAsset(name string) RuntimeAsset {
	file := name + ".js"
	read := func(suffix string) []byte {
		body, err := managedAssetsFS.ReadFile(file + suffix)
		if err != nil {
			panic(err)
		}
		return body
	}
	source := read("")
	return RuntimeAsset{
		Name: name, Path: fmt.Sprintf("%s%s.%x.js", runtimeAssetPrefix, name, sha256.Sum256(source)),
		Source: source, Gzip: read(".gz"), Brotli: read(".br"),
	}
}

var (
	HostCompatibilityAsset = embeddedRuntimeAsset("host-compat")
	ManagedNavigationAsset = embeddedRuntimeAsset("navigation-managed")
	ManagedPatchAsset      = embeddedRuntimeAsset("patch-managed")
	ManagedRelayAsset      = embeddedRuntimeAsset("relay-managed")
	// IslandCoreAsset is the bootstrap for a page whose islands are all
	// compiled ahead of time and that uses no other runtime feature.
	IslandCoreAsset = embeddedRuntimeAsset("islands-managed")
	// NavigationLoaderAsset fetches the navigation runtime on demand.
	NavigationLoaderAsset = embeddedRuntimeAsset("navigation-loader")

	navigationCompanionAssets = [...]RuntimeAsset{
		embeddedRuntimeAsset("navigation-cues"),
		embeddedRuntimeAsset("navigation-countdown"),
		embeddedRuntimeAsset("navigation-reorder"),
		embeddedRuntimeAsset("navigation-transfer"),
	}
)

var managedRuntimeAssets = append([]RuntimeAsset{
	HostCompatibilityAsset, ManagedNavigationAsset, ManagedPatchAsset, ManagedRelayAsset,
	IslandCoreAsset, NavigationLoaderAsset,
}, navigationCompanionAssets[:]...)

// NavigationCompanionAssets returns the companions in document script order.
func NavigationCompanionAssets() []RuntimeAsset {
	return slices.Clone(navigationCompanionAssets[:])
}

// ManagedRuntimeAssets lists the embedded scripts used by managed delivery.
func ManagedRuntimeAssets() []RuntimeAsset {
	return slices.Clone(managedRuntimeAssets)
}

// LookupRuntimeAsset also recognizes old hashed paths to support cached HTML.
func LookupRuntimeAsset(ref string) (RuntimeAsset, bool) {
	if !strings.HasPrefix(ref, runtimeAssetPrefix) {
		return RuntimeAsset{}, false
	}
	if _, ok := NavigationRuntimeAssetHash(ref); ok {
		return RuntimeAsset{"navigation", NavigationRuntimePath, []byte(NavigationRuntime), NavigationRuntimeGzip, NavigationRuntimeBrotli}, true
	}
	for _, asset := range managedRuntimeAssets {
		if _, ok := runtimeAssetHash(ref, asset.Name); ok {
			return asset, true
		}
	}
	for _, asset := range navigationCompanionAssets {
		if ref == runtimeAssetPrefix+asset.Name+".js" {
			return asset, true
		}
	}
	return RuntimeAsset{}, false
}

// HostCompatibilityScript emits the shared provider before its consumers.
func HostCompatibilityScript(nonce string) string {
	nonceAttr := ""
	if nonce != "" {
		nonceAttr = ` nonce="` + html.EscapeString(nonce) + `"`
	}
	return "<script defer data-gosx-script=\"host-compat\" crossorigin=\"anonymous\" referrerpolicy=\"no-referrer\" src=\"" +
		HostCompatibilityAsset.Path + "\"" + nonceAttr + "></script>"
}
