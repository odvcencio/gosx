package bundle

import (
	"regexp"
	"strings"
	"testing"
)

// TestLocalShadowFormulasMatchTheBrowser compares the lines of the native lit
// shader that filter a local shadow map with the browser's. It proves that both
// copies still hold them, not that two pictures are equal.
func TestLocalShadowFormulasMatchTheBrowser(t *testing.T) {
	js := readJSWebGPURenderer(t)
	clean := strings.NewReplacer("\",\n", "", "vec2<f32>", "vec2f", "\t", "", "\n", "", " ", "", `"`, "").Replace
	native, browser := clean(litWGSL), clean(js)
	for _, term := range []struct{ name, native, browser string }{
		{"hard taps", "SHADOW_HARD=array<vec2f,4>(vec2f(0.85,0.35),vec2f(-0.85,-0.35),vec2f(-0.35,0.85),vec2f(0.35,-0.85))",
			"kShadowHard4=array<vec2f,4>(vec2f(0.85,0.35),vec2f(-0.85,-0.35),vec2f(-0.35,0.85),vec2f(0.35,-0.85))"},
		{"map of a point light", "if(a.x>=a.y&&a.x>=a.z){returnselect(1u,0u,d.x>=0.0);}if(a.y>=a.x&&a.y>=a.z){returnselect(3u,2u,d.y>=0.0);}returnselect(5u,4u,d.z>=0.0);",
			"if(a.x>=a.y&&a.x>=a.z){returnselect(1u,0u,d.x>=0.0);}if(a.y>=a.x&&a.y>=a.z){returnselect(3u,2u,d.y>=0.0);}returnselect(5u,4u,d.z>=0.0);"},
		{"bias of a point light", "mix(light.position.xyz,worldPos,1.0-localShadows[index].params.x)", "mix(light.posRange.xyz,worldPos,1.0-face.params.x)"},
		{"turn of the taps", "vec2f(12.9898,78.233)))*43758.5453)*6.2831853", "vec2f(12.9898,78.233)))*43758.5453)*6.2831853"},
		{"search width", "max(1.0,softness*32.0)", "max(1.0,softness*32.0)"},
		{"penumbra", "max(1.0,clamp(penumbra*128.0,1.0,softness*96.0))", "max(1.0,clamp(penumbra*128.0,1.0,softness*96.0))"},
	} {
		if !strings.Contains(native, term.native) {
			t.Errorf("%s: the native shader lacks %s", term.name, term.native)
		}
		if !strings.Contains(browser, term.browser) {
			t.Errorf("%s: the browser shader lacks %s", term.name, term.browser)
		}
	}
	disk := regexp.MustCompile(`-?\d\.\d{8}`)
	nativeDisk := disk.FindAllString(between(t, native, "SHADOW_DISK=", ";"), -1)
	browserDisk := disk.FindAllString(between(t, browser, "kShadowDisk8=", ";"), -1)
	if len(nativeDisk) != 16 || strings.Join(nativeDisk, " ") != strings.Join(browserDisk, " ") {
		t.Errorf("the soft taps differ:\nnative  %v\nbrowser %v", nativeDisk, browserDisk)
	}
}

func between(t *testing.T, s, from, to string) string {
	t.Helper()
	_, rest, ok := strings.Cut(s, from)
	if !ok {
		t.Fatalf("%s is missing", from)
	}
	part, _, _ := strings.Cut(rest, to)
	return part
}
