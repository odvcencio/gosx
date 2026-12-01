package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	neturl "net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
)

const (
	DeployTargetEdge    = "edge"
	DeployTargetCloud   = "cloud"
	DeployTargetDesktop = "desktop"
)

const (
	CloudProviderContainer = "container"
	CloudProviderFly       = "fly"
	CloudProviderVercel    = "vercel"
	CloudProviderGeneric   = "generic"
)

// DeployTargetConfig configures target-specific validation and deploy planning
// for `--target=edge|cloud|desktop`.
type DeployTargetConfig struct {
	Target          string        `json:"target"`
	EdgeProvider    string        `json:"edgeProvider,omitempty"`
	CloudProvider   string        `json:"cloudProvider,omitempty"`
	DesktopOS       string        `json:"desktopOS,omitempty"`
	DistDir         string        `json:"distDir,omitempty"`
	OriginURL       string        `json:"originURL,omitempty"`
	OriginEnv       string        `json:"originEnv,omitempty"`
	AssetsNamespace string        `json:"assetsNamespace,omitempty"`
	ListenAddr      string        `json:"listenAddr,omitempty"`
	AppName         string        `json:"appName,omitempty"`
	Routes          []exportRoute `json:"routes,omitempty"`
	IslandChunks    []string      `json:"islandChunks,omitempty"`
	Offline         bool          `json:"offline,omitempty"`
	MSIX            bool          `json:"msix,omitempty"`
	Sign            bool          `json:"sign,omitempty"`
	VerifyBundle    bool          `json:"verifyBundle,omitempty"`
	WriteArtifacts  bool          `json:"writeArtifacts,omitempty"`
}

// DeployStep describes one ordered action in a multi-target deployment plan.
type DeployStep struct {
	Name        string   `json:"name"`
	Command     string   `json:"command,omitempty"`
	Description string   `json:"description"`
	Artifacts   []string `json:"artifacts,omitempty"`
	Required    bool     `json:"required"`
}

// DeployPlan is the deterministic deployment plan emitted by PlanDeployTarget.
type DeployPlan struct {
	SchemaVersion        int                  `json:"schemaVersion"`
	Target               string               `json:"target"`
	Provider             string               `json:"provider"`
	DistDir              string               `json:"distDir,omitempty"`
	StaticOnly           bool                 `json:"staticOnly"`
	RequiresServerBinary bool                 `json:"requiresServerBinary"`
	EnvVars              []string             `json:"envVars,omitempty"`
	Artifacts            []string             `json:"artifacts"`
	PrewarmRoutes        []string             `json:"prewarmRoutes,omitempty"`
	Steps                []DeployStep         `json:"steps"`
	Warnings             []string             `json:"warnings,omitempty"`
	EdgeBundle           *EdgeSSRBundleResult `json:"edgeBundle,omitempty"`
}

// ParseDeployTargetFlags parses `--target=edge|cloud|desktop` and related
// planner flags, returning the parsed config and remaining positional args.
func ParseDeployTargetFlags(args []string) (DeployTargetConfig, []string, error) {
	cfg := DeployTargetConfig{
		Target: DeployTargetCloud,
	}
	var rest []string
	expectValue := ""
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if expectValue != "" {
			if err := assignDeployTargetFlag(&cfg, expectValue, arg); err != nil {
				return DeployTargetConfig{}, nil, err
			}
			expectValue = ""
			continue
		}
		switch {
		case arg == "--target" || arg == "--edge-provider" || arg == "--cloud-provider" || arg == "--desktop-os" || arg == "--dist" || arg == "--origin" || arg == "--listen" || arg == "--app":
			expectValue = arg
		case strings.HasPrefix(arg, "--target="):
			cfg.Target = strings.TrimPrefix(arg, "--target=")
		case strings.HasPrefix(arg, "--edge-provider="):
			cfg.EdgeProvider = strings.TrimPrefix(arg, "--edge-provider=")
		case strings.HasPrefix(arg, "--cloud-provider="):
			cfg.CloudProvider = strings.TrimPrefix(arg, "--cloud-provider=")
		case strings.HasPrefix(arg, "--desktop-os="):
			cfg.DesktopOS = strings.TrimPrefix(arg, "--desktop-os=")
		case strings.HasPrefix(arg, "--dist="):
			cfg.DistDir = strings.TrimPrefix(arg, "--dist=")
		case strings.HasPrefix(arg, "--origin="):
			cfg.OriginURL = strings.TrimPrefix(arg, "--origin=")
		case strings.HasPrefix(arg, "--listen="):
			cfg.ListenAddr = strings.TrimPrefix(arg, "--listen=")
		case strings.HasPrefix(arg, "--app="):
			cfg.AppName = strings.TrimPrefix(arg, "--app=")
		case arg == "--offline":
			cfg.Offline = true
		case arg == "--msix":
			cfg.MSIX = true
		case arg == "--sign":
			cfg.Sign = true
		case arg == "--verify":
			cfg.VerifyBundle = true
		case arg == "--write":
			cfg.WriteArtifacts = true
		default:
			rest = append(rest, arg)
		}
	}
	if expectValue != "" {
		return DeployTargetConfig{}, nil, fmt.Errorf("deploy target: flag %s requires a value", expectValue)
	}
	return cfg, rest, nil
}

func assignDeployTargetFlag(cfg *DeployTargetConfig, flagName, value string) error {
	switch flagName {
	case "--target":
		cfg.Target = value
	case "--edge-provider":
		cfg.EdgeProvider = value
	case "--cloud-provider":
		cfg.CloudProvider = value
	case "--desktop-os":
		cfg.DesktopOS = value
	case "--dist":
		cfg.DistDir = value
	case "--origin":
		cfg.OriginURL = value
	case "--listen":
		cfg.ListenAddr = value
	case "--app":
		cfg.AppName = value
	default:
		return fmt.Errorf("deploy target: unknown flag %s", flagName)
	}
	return nil
}

func normalizeDeployTarget(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case DeployTargetEdge:
		return DeployTargetEdge, nil
	case "", DeployTargetCloud:
		return DeployTargetCloud, nil
	case DeployTargetDesktop:
		return DeployTargetDesktop, nil
	default:
		return "", fmt.Errorf("deploy target: unsupported --target=%q (want edge, cloud, or desktop)", raw)
	}
}

func normalizeCloudProvider(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", CloudProviderContainer:
		return CloudProviderContainer, nil
	case CloudProviderFly:
		return CloudProviderFly, nil
	case CloudProviderVercel:
		return CloudProviderVercel, nil
	case CloudProviderGeneric:
		return CloudProviderGeneric, nil
	default:
		return "", fmt.Errorf("deploy target: unsupported cloud provider %q (want container, fly, vercel, or generic)", raw)
	}
}

func normalizeDesktopOS(raw string) (string, error) {
	v := strings.ToLower(strings.TrimSpace(raw))
	if v == "" {
		v = runtime.GOOS
	}
	switch v {
	case "windows", "linux", "darwin":
		return v, nil
	case "macos":
		return "darwin", nil
	default:
		return "", fmt.Errorf("deploy target: unsupported desktop OS %q (want windows, linux, or darwin)", raw)
	}
}

// ValidateDeployTargetConfig validates target-specific deploy flags and bundle
// settings before generating a deploy plan.
func ValidateDeployTargetConfig(cfg DeployTargetConfig) error {
	target, err := normalizeDeployTarget(cfg.Target)
	if err != nil {
		return err
	}

	if cfg.OriginURL != "" {
		if err := validateHTTPOriginURL(cfg.OriginURL); err != nil {
			return err
		}
	}
	if cfg.ListenAddr != "" {
		if err := validateListenAddr(cfg.ListenAddr); err != nil {
			return err
		}
	}
	if cfg.VerifyBundle && strings.TrimSpace(cfg.DistDir) == "" {
		return errors.New("deploy target: --verify requires a bundle directory (--dist)")
	}
	if cfg.WriteArtifacts && strings.TrimSpace(cfg.DistDir) == "" {
		return errors.New("deploy target: --write requires a bundle directory (--dist)")
	}

	switch target {
	case DeployTargetEdge:
		if _, err := normalizeEdgeProvider(cfg.EdgeProvider); err != nil {
			return err
		}
		if cfg.MSIX {
			return errors.New("deploy target: --msix is only supported for --target=desktop")
		}
		if cfg.Sign {
			return errors.New("deploy target: --sign is only supported for --target=desktop")
		}
		if cfg.DesktopOS != "" {
			return errors.New("deploy target: --desktop-os cannot be used with --target=edge")
		}
	case DeployTargetCloud:
		if _, err := normalizeCloudProvider(cfg.CloudProvider); err != nil {
			return err
		}
		if cfg.MSIX {
			return errors.New("deploy target: --msix is only supported for --target=desktop")
		}
		if cfg.Sign {
			return errors.New("deploy target: --sign is only supported for --target=desktop")
		}
		if cfg.EdgeProvider != "" {
			return errors.New("deploy target: --edge-provider cannot be used with --target=cloud")
		}
		if cfg.DesktopOS != "" {
			return errors.New("deploy target: --desktop-os cannot be used with --target=cloud")
		}
	case DeployTargetDesktop:
		desktopOS, err := normalizeDesktopOS(cfg.DesktopOS)
		if err != nil {
			return err
		}
		if strings.TrimSpace(cfg.AppName) == "" {
			return errors.New("deploy target: desktop target requires --app name")
		}
		if cfg.MSIX && desktopOS != "windows" {
			return fmt.Errorf("deploy target: --msix requires windows desktop target (got %s)", desktopOS)
		}
		if cfg.EdgeProvider != "" {
			return errors.New("deploy target: --edge-provider cannot be used with --target=desktop")
		}
		if cfg.CloudProvider != "" {
			return errors.New("deploy target: --cloud-provider cannot be used with --target=desktop")
		}
	}

	for _, route := range cfg.Routes {
		if route.File != "" && !safeDeploymentPath(route.File) {
			return fmt.Errorf("deploy target: invalid static route file %q", route.File)
		}
	}

	if cfg.VerifyBundle {
		if target == DeployTargetCloud {
			if _, err := checkDeploymentBundle(cfg.DistDir); err != nil {
				return fmt.Errorf("deploy target bundle check: %w", err)
			}
		} else {
			info, err := os.Stat(cfg.DistDir)
			if err != nil {
				return fmt.Errorf("deploy target bundle check: %w", err)
			}
			if !info.IsDir() {
				return fmt.Errorf("deploy target bundle check: %s is not a directory", cfg.DistDir)
			}
		}
	}

	return nil
}

// PlanDeployTarget validates cfg and produces a deterministic multi-target
// deployment plan for edge, cloud, or desktop distribution.
func PlanDeployTarget(cfg DeployTargetConfig) (DeployPlan, error) {
	if err := ValidateDeployTargetConfig(cfg); err != nil {
		return DeployPlan{}, err
	}
	target, _ := normalizeDeployTarget(cfg.Target)
	distDir := strings.TrimSpace(cfg.DistDir)
	routes := append([]exportRoute(nil), cfg.Routes...)
	var assetRefs []string
	var basePath string

	if distDir != "" {
		if loaded, err := loadExportManifestIfPresent(distDir); err == nil && loaded != nil {
			if len(routes) == 0 {
				routes = loaded.Routes
			}
			basePath = loaded.BasePath
			assetRefs = loaded.AssetRefs
		} else if err != nil {
			return DeployPlan{}, err
		}
	}

	switch target {
	case DeployTargetEdge:
		return planEdgeDeployTarget(cfg, distDir, basePath, routes, assetRefs)
	case DeployTargetCloud:
		return planCloudDeployTarget(cfg, distDir, routes)
	case DeployTargetDesktop:
		return planDesktopDeployTarget(cfg, distDir)
	default:
		return DeployPlan{}, fmt.Errorf("deploy target: unhandled target %q", target)
	}
}

func planEdgeDeployTarget(cfg DeployTargetConfig, distDir, basePath string, routes []exportRoute, assetRefs []string) (DeployPlan, error) {
	provider, _ := normalizeEdgeProvider(cfg.EdgeProvider)
	originEnv := strings.TrimSpace(cfg.OriginEnv)
	if originEnv == "" {
		originEnv = "GOSX_ORIGIN"
	}
	assetsNS := strings.TrimSpace(cfg.AssetsNamespace)
	if assetsNS == "" {
		assetsNS = "ASSETS"
	}

	stageDist := ""
	if cfg.WriteArtifacts {
		stageDist = distDir
	}

	bundle, err := BuildEdgeSSRBundle(EdgeSSRBundleOptions{
		Provider:        provider,
		DistDir:         stageDist,
		OriginEnv:       originEnv,
		AssetsNamespace: assetsNS,
		Manifest: exportManifest{
			BasePath:  basePath,
			Routes:    routes,
			AssetRefs: assetRefs,
		},
		BuiltServer:  cfg.OriginURL != "",
		IslandChunks: cfg.IslandChunks,
	})
	if err != nil {
		return DeployPlan{}, err
	}

	prewarmPaths := make([]string, 0, len(bundle.PrewarmManifest.Routes))
	for _, r := range bundle.PrewarmManifest.Routes {
		prewarmPaths = append(prewarmPaths, r.Path)
	}
	artifacts := make([]string, 0, len(bundle.Files)+1)
	for rel := range bundle.Files {
		artifacts = append(artifacts, rel)
	}
	if cfg.WriteArtifacts {
		artifacts = append(artifacts, "platform/deployment.json", "platform/vercel.json")
	}
	sort.Strings(artifacts)

	envVars := []string{originEnv}
	var warnings []string
	if strings.TrimSpace(cfg.OriginURL) == "" {
		warnings = append(warnings, "origin URL unset; dynamic/authenticated requests will require "+originEnv+" at deploy time")
	}

	deployCmd := "wrangler deploy --config platform/wrangler.toml"
	switch provider {
	case EdgeProviderFastly:
		deployCmd = "fastly compute publish --package platform/fastly.toml"
	case EdgeProviderDeno:
		deployCmd = "deployctl deploy --project=" + fallbackAppName(cfg.AppName) + " " + bundle.EntryFile
	}

	return DeployPlan{
		SchemaVersion:        1,
		Target:               DeployTargetEdge,
		Provider:             provider,
		DistDir:              distDir,
		StaticOnly:           cfg.OriginURL == "",
		RequiresServerBinary: cfg.OriginURL != "",
		EnvVars:              envVars,
		Artifacts:            artifacts,
		PrewarmRoutes:        prewarmPaths,
		Warnings:             warnings,
		EdgeBundle:           &bundle,
		Steps: []DeployStep{
			{
				Name:        "build-static-and-edge",
				Command:     "gosx build --prod",
				Description: "Build AOT islands, precompressed runtime assets, and prerendered HTML routes",
				Artifacts:   []string{"static", "assets", "export.json"},
				Required:    true,
			},
			{
				Name:        "emit-edge-ssr-bundle",
				Description: "Generate " + provider + " edge worker adapter and pre-warmed route manifest",
				Artifacts:   []string{bundle.EntryFile, bundle.ConfigFile, bundle.ManifestFile},
				Required:    true,
			},
			{
				Name:        "publish-edge-worker",
				Command:     deployCmd,
				Description: "Deploy edge worker and static asset bundle to " + provider,
				Artifacts:   artifacts,
				Required:    true,
			},
		},
	}, nil
}

func planCloudDeployTarget(cfg DeployTargetConfig, distDir string, routes []exportRoute) (DeployPlan, error) {
	provider, _ := normalizeCloudProvider(cfg.CloudProvider)
	listenAddr := strings.TrimSpace(cfg.ListenAddr)
	if listenAddr == "" {
		listenAddr = ":8080"
	}

	artifacts := []string{
		"assets",
		"build.json",
		"bundle-policy.json",
		"run.sh",
		"server/app",
	}
	if len(routes) > 0 {
		artifacts = append(artifacts, "export.json", "static")
	}
	if cfg.Offline {
		artifacts = append(artifacts, "offline/offline-manifest.json")
	}
	sort.Strings(artifacts)

	prewarmPaths := make([]string, 0, len(routes))
	for _, r := range routes {
		prewarmPaths = append(prewarmPaths, normalizeExportRoutePath(r.Path))
	}
	sort.Strings(prewarmPaths)

	deployCmd := "./run.sh"
	switch provider {
	case CloudProviderFly:
		deployCmd = "flyctl deploy"
	case CloudProviderVercel:
		deployCmd = "vercel deploy --prebuilt"
	case CloudProviderContainer:
		deployCmd = "gosx deploy check " + fallbackDistDir(distDir) + " && ./run.sh"
	}

	return DeployPlan{
		SchemaVersion:        1,
		Target:               DeployTargetCloud,
		Provider:             provider,
		DistDir:              distDir,
		StaticOnly:           false,
		RequiresServerBinary: true,
		EnvVars:              []string{"PORT", "GOSX_LISTEN_ADDR", "GOSX_SESSION_SECRET"},
		Artifacts:            artifacts,
		PrewarmRoutes:        prewarmPaths,
		Steps: []DeployStep{
			{
				Name:        "build-prod-bundle",
				Command:     "gosx build --prod",
				Description: "Compile Go server binary, WASM runtimes, and prerendered static cache",
				Artifacts:   []string{"server/app", "run.sh", "build.json"},
				Required:    true,
			},
			{
				Name:        "verify-cloud-bundle",
				Command:     "gosx deploy check --json " + fallbackDistDir(distDir),
				Description: "Verify asset checksums, bundle policy, and launch scripts offline",
				Artifacts:   []string{"bundle-policy.json", "build.json"},
				Required:    true,
			},
			{
				Name:        "launch-cloud-service",
				Command:     deployCmd,
				Description: "Start server on " + listenAddr + " for " + provider + " runtime",
				Artifacts:   artifacts,
				Required:    true,
			},
		},
	}, nil
}

func planDesktopDeployTarget(cfg DeployTargetConfig, distDir string) (DeployPlan, error) {
	desktopOS, _ := normalizeDesktopOS(cfg.DesktopOS)
	appName := strings.TrimSpace(cfg.AppName)

	hostBinary := appName
	if desktopOS == "windows" && !strings.HasSuffix(strings.ToLower(hostBinary), ".exe") {
		hostBinary += ".exe"
	}

	artifacts := []string{
		hostBinary,
		"offline/offline-manifest.json",
		"resources",
	}
	if cfg.MSIX {
		artifacts = append(artifacts, appName+".msix", appName+".appinstaller")
	}
	sort.Strings(artifacts)

	steps := []DeployStep{
		{
			Name:        "build-offline-bundle",
			Command:     "gosx build --prod --offline",
			Description: "Stage immutable offline assets and native host resources",
			Artifacts:   []string{"offline/offline-manifest.json"},
			Required:    true,
		},
		{
			Name:        "build-desktop-host",
			Command:     "gosx desktop package",
			Description: "Package native desktop host (" + desktopOS + ") with WebGPU parity contract",
			Artifacts:   []string{hostBinary},
			Required:    true,
		},
	}
	if cfg.MSIX || cfg.Sign {
		desc := "Sign native desktop artifacts"
		if cfg.MSIX {
			desc = "Package and sign Windows MSIX + AppInstaller bundle"
		}
		steps = append(steps, DeployStep{
			Name:        "sign-and-package",
			Command:     "gosx build --offline --msix --sign",
			Description: desc,
			Artifacts:   artifacts,
			Required:    true,
		})
	}

	return DeployPlan{
		SchemaVersion:        1,
		Target:               DeployTargetDesktop,
		Provider:             desktopOS,
		DistDir:              distDir,
		StaticOnly:           false,
		RequiresServerBinary: true,
		EnvVars:              []string{"GOSX_DESKTOP_DATA_DIR", "GOSX_UPDATE_URL"},
		Artifacts:            artifacts,
		Steps:                steps,
	}, nil
}

func loadExportManifestIfPresent(distDir string) (*exportManifest, error) {
	path := filepath.Join(distDir, "export.json")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	var m exportManifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return &m, nil
}

func validateHTTPOriginURL(raw string) error {
	parsed, err := neturl.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("deploy target: invalid origin URL %q: %w", raw, err)
	}
	if (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return fmt.Errorf("deploy target: origin URL %q must use http:// or https:// with a host", raw)
	}
	return nil
}

func validateListenAddr(addr string) error {
	trimmed := strings.TrimSpace(addr)
	if strings.HasPrefix(trimmed, ":") {
		trimmed = "0.0.0.0" + trimmed
	}
	_, portStr, err := net.SplitHostPort(trimmed)
	if err != nil {
		return fmt.Errorf("deploy target: invalid listen address %q: %w", addr, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return fmt.Errorf("deploy target: invalid listen port in %q", addr)
	}
	return nil
}

func fallbackAppName(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "gosx-app"
	}
	return trimmed
}

func fallbackDistDir(distDir string) string {
	trimmed := strings.TrimSpace(distDir)
	if trimmed == "" {
		return "dist"
	}
	return trimmed
}
