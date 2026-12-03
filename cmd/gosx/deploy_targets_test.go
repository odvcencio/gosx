package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestDeployTargetParseFlags(t *testing.T) {
	cfg, rest, err := ParseDeployTargetFlags([]string{
		"--target=edge",
		"--edge-provider", "fastly",
		"--origin=https://api.example.com",
		"--dist", "dist",
		"--verify",
		"--write",
		"extra-arg",
	})
	if err != nil {
		t.Fatalf("ParseDeployTargetFlags: %v", err)
	}
	if cfg.Target != DeployTargetEdge || cfg.EdgeProvider != "fastly" || cfg.OriginURL != "https://api.example.com" || cfg.DistDir != "dist" || !cfg.VerifyBundle || !cfg.WriteArtifacts {
		t.Fatalf("unexpected parsed config: %+v", cfg)
	}
	if !slices.Equal(rest, []string{"extra-arg"}) {
		t.Fatalf("rest = %v, want [extra-arg]", rest)
	}

	if _, _, err := ParseDeployTargetFlags([]string{"--target"}); err == nil {
		t.Fatal("expected error for missing --target value")
	}
}

func TestDeployTargetValidationErrors(t *testing.T) {
	cases := []struct {
		name string
		cfg  DeployTargetConfig
		want string
	}{
		{"unknown target", DeployTargetConfig{Target: "mobile"}, "unsupported --target"},
		{"unknown edge provider", DeployTargetConfig{Target: "edge", EdgeProvider: "akamai"}, "unsupported provider"},
		{"unknown cloud provider", DeployTargetConfig{Target: "cloud", CloudProvider: "heroku"}, "unsupported cloud provider"},
		{"unknown desktop os", DeployTargetConfig{Target: "desktop", DesktopOS: "solaris", AppName: "Game"}, "unsupported desktop OS"},
		{"bad origin url", DeployTargetConfig{Target: "edge", OriginURL: "ftp://bad.example"}, "http:// or https://"},
		{"bad listen addr", DeployTargetConfig{Target: "cloud", ListenAddr: ":99999"}, "invalid listen port"},
		{"msix on edge", DeployTargetConfig{Target: "edge", MSIX: true}, "--msix is only supported"},
		{"sign on cloud", DeployTargetConfig{Target: "cloud", Sign: true}, "--sign is only supported"},
		{"msix on linux", DeployTargetConfig{Target: "desktop", DesktopOS: "linux", AppName: "Game", MSIX: true}, "requires windows"},
		{"missing app name on desktop", DeployTargetConfig{Target: "desktop", DesktopOS: "windows"}, "requires --app"},
		{"edge provider on cloud", DeployTargetConfig{Target: "cloud", EdgeProvider: "cloudflare"}, "--edge-provider cannot be used"},
		{"verify without dist", DeployTargetConfig{Target: "cloud", VerifyBundle: true}, "--verify requires"},
		{"traversal route", DeployTargetConfig{Target: "edge", Routes: []exportRoute{{Path: "/", File: "../escape.html"}}}, "invalid static route file"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateDeployTargetConfig(tc.cfg)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("ValidateDeployTargetConfig(%+v) = %v, want substring %q", tc.cfg, err, tc.want)
			}
		})
	}
}

func TestDeployTargetPlanEdgeCloudDesktop(t *testing.T) {
	t.Run("edge-cloudflare-with-export-manifest", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "export.json"), []byte(`{"basePath":"/play","pages":["/","/match"],"routes":[{"path":"/","file":"index.html"},{"path":"/match","file":"match/index.html","revalidateSeconds":30}]}`), 0644); err != nil {
			t.Fatal(err)
		}
		plan, err := PlanDeployTarget(DeployTargetConfig{
			Target:         DeployTargetEdge,
			EdgeProvider:   "cloudflare",
			DistDir:        dir,
			WriteArtifacts: true,
			IslandChunks:   []string{"/gosx/assets/runtime/island-hud.wasm"},
		})
		if err != nil {
			t.Fatalf("PlanDeployTarget(edge): %v", err)
		}
		if plan.Target != DeployTargetEdge || plan.Provider != EdgeProviderCloudflare || !plan.StaticOnly || plan.RequiresServerBinary {
			t.Fatalf("unexpected edge plan header: %+v", plan)
		}
		if len(plan.PrewarmRoutes) != 2 || plan.EdgeBundle == nil {
			t.Fatalf("expected prewarm routes and EdgeBundle, got %+v", plan)
		}
		if _, err := os.Stat(filepath.Join(dir, "edge", "prewarm-routes.json")); err != nil {
			t.Fatalf("expected staged prewarm-routes.json: %v", err)
		}
		if _, err := os.Stat(filepath.Join(dir, "platform", "wrangler.toml")); err != nil {
			t.Fatalf("expected staged wrangler.toml: %v", err)
		}
	})

	t.Run("cloud-with-bundle-verification", func(t *testing.T) {
		dir, _ := deploymentFixture(t)
		plan, err := PlanDeployTarget(DeployTargetConfig{
			Target:        DeployTargetCloud,
			CloudProvider: "fly",
			DistDir:       dir,
			ListenAddr:    ":8080",
			VerifyBundle:  true,
		})
		if err != nil {
			t.Fatalf("PlanDeployTarget(cloud): %v", err)
		}
		if plan.Target != DeployTargetCloud || plan.Provider != CloudProviderFly || !plan.RequiresServerBinary {
			t.Fatalf("unexpected cloud plan: %+v", plan)
		}
		if len(plan.Steps) != 3 {
			t.Fatalf("cloud plan steps = %d, want 3", len(plan.Steps))
		}
	})

	t.Run("desktop-windows-msix-and-macos", func(t *testing.T) {
		winPlan, err := PlanDeployTarget(DeployTargetConfig{
			Target:    DeployTargetDesktop,
			DesktopOS: "windows",
			AppName:   "Starship",
			MSIX:      true,
			Sign:      true,
		})
		if err != nil {
			t.Fatalf("PlanDeployTarget(desktop/windows): %v", err)
		}
		if winPlan.Provider != "windows" || len(winPlan.Steps) != 3 {
			t.Fatalf("unexpected windows plan: %+v", winPlan)
		}
		if !slices.Contains(winPlan.Artifacts, "Starship.exe") || !slices.Contains(winPlan.Artifacts, "Starship.msix") {
			t.Fatalf("missing windows/msix artifacts: %v", winPlan.Artifacts)
		}

		macPlan, err := PlanDeployTarget(DeployTargetConfig{
			Target:    DeployTargetDesktop,
			DesktopOS: "macos",
			AppName:   "Starship",
		})
		if err != nil {
			t.Fatalf("PlanDeployTarget(desktop/macos): %v", err)
		}
		if macPlan.Provider != "darwin" || !slices.Contains(macPlan.Artifacts, "Starship") {
			t.Fatalf("unexpected macos plan: %+v", macPlan)
		}
	})
}
