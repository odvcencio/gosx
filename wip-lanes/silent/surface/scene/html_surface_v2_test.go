package scene

import (
	"math"
	"strings"
	"testing"
)

func TestHTMLSurfaceV2RaycastUVAndDOMRouting(t *testing.T) {
	surface := HTMLSurface{
		ID:            "hud-panel",
		Target:        "console",
		Markup:        `<button id="buy">Buy</button>`,
		Position:      Vec3(0, 1, 0),
		Rotation:      Euler{X: -math.Pi / 2},
		SurfaceWidth:  2.0,
		SurfaceHeight: 1.0,
		TextureWidth:  800,
		TextureHeight: 400,
		Interactive:   true,
		WheelScroll:   true,
	}

	quad := BuildHTMLSurfaceQuad(surface)
	if !quad.Interactive || !quad.WheelScroll || quad.PointerEvents != "auto" {
		t.Fatalf("expected interactive quad metadata, got %+v", quad)
	}
	if math.Abs(quad.Normal.Z-1) > 1e-6 {
		t.Fatalf("expected upright wall normal +Z, got %+v", quad.Normal)
	}

	// Center ray hits (u=0.5, v=0.5) -> DOM (400, 200).
	centerRay := Ray{Origin: Vec3(0, 1, 3), Direction: Vec3(0, 0, -1)}
	hit, ok := RaycastHTMLSurface(surface, centerRay)
	if !ok {
		t.Fatal("expected center ray to hit HTMLSurface quad")
	}
	if !hit.FrontFace || math.Abs(hit.Distance-3) > 1e-6 {
		t.Fatalf("unexpected hit distance/face: %+v", hit)
	}
	if math.Abs(hit.U-0.5) > 1e-6 || math.Abs(hit.V-0.5) > 1e-6 {
		t.Fatalf("expected center UV (0.5, 0.5), got (%v, %v)", hit.U, hit.V)
	}
	if math.Abs(hit.DOMX-400) > 1e-4 || math.Abs(hit.DOMY-200) > 1e-4 {
		t.Fatalf("expected center DOM (400, 200), got (%v, %v)", hit.DOMX, hit.DOMY)
	}

	// Upper-left quadrant: x = -0.5 (u=0.25), y = 1.25 (v=0.25) -> DOM (200, 100).
	ulRay := Ray{Origin: Vec3(-0.5, 1.25, 3), Direction: Vec3(0, 0, -1)}
	ulHit, ok := RaycastHTMLSurface(surface, ulRay)
	if !ok {
		t.Fatal("expected upper-left ray to hit HTMLSurface quad")
	}
	if math.Abs(ulHit.U-0.25) > 1e-6 || math.Abs(ulHit.V-0.25) > 1e-6 {
		t.Fatalf("expected upper-left UV (0.25, 0.25), got (%v, %v)", ulHit.U, ulHit.V)
	}
	if math.Abs(ulHit.DOMX-200) > 1e-4 || math.Abs(ulHit.DOMY-100) > 1e-4 {
		t.Fatalf("expected upper-left DOM (200, 100), got (%v, %v)", ulHit.DOMX, ulHit.DOMY)
	}

	// Route hover, click, and wheel events through RouteHTMLSurfacePointer.
	for _, kind := range []string{"hover", "click", "wheel"} {
		ev, routed := RouteHTMLSurfacePointer(surface, ulRay, kind, 0, 120)
		if !routed {
			t.Fatalf("expected %s event to route", kind)
		}
		if ev.SurfaceID != "hud-panel" || math.Abs(ev.DOMX-200) > 1e-4 || math.Abs(ev.DOMY-100) > 1e-4 {
			t.Fatalf("unexpected routed %s event: %+v", kind, ev)
		}
		if kind == "wheel" && (!ev.WheelRouted || ev.DeltaY != 120) {
			t.Fatalf("expected wheel deltaY=120, got %+v", ev)
		}
	}

	// Back-face ray is rejected unless DoubleSided is true.
	backRay := Ray{Origin: Vec3(0, 1, -3), Direction: Vec3(0, 0, 1)}
	if _, ok := RaycastHTMLSurface(surface, backRay); ok {
		t.Fatal("expected back-face hit rejected when DoubleSided is false")
	}
	surface.DoubleSided = true
	backHit, ok := RaycastHTMLSurface(surface, backRay)
	if !ok || backHit.FrontFace {
		t.Fatalf("expected DoubleSided back-face hit with FrontFace=false, got ok=%v hit=%+v", ok, backHit)
	}

	// Non-interactive surface refuses pointer routing.
	passive := surface
	passive.Interactive = false
	passive.PointerEvents = "none"
	if _, routed := RouteHTMLSurfacePointer(passive, ulRay, "click", 0, 0); routed {
		t.Fatal("expected non-interactive surface to reject click routing")
	}
}

func TestHTMLSurfaceV2WebGPUUploadSafetyAndGPUTextQuad(t *testing.T) {
	svgSurface := HTMLSurface{
		ID:            "card",
		Markup:        `<div>Hello</div>`,
		TextureWidth:  512,
		TextureHeight: 256,
	}
	plan := PlanHTMLSurfaceUpload(svgSurface)
	if plan.RenderMode != HTMLSurfaceRenderSVGForeignObject {
		t.Fatalf("expected svg-foreignobject mode, got %q", plan.RenderMode)
	}
	if !plan.UsesForeignObject || !plan.RequiresCanvasBridge || plan.UploadSource != HTMLSurfaceUploadCanvas2D {
		t.Fatalf("expected Canvas2D staging bridge for SVG foreignObject: %+v", plan)
	}
	if plan.PremultipliedAlpha || !plan.SafeCopyExternalImage || plan.OverBudget {
		t.Fatalf("unexpected upload safety flags: %+v", plan)
	}

	overBudget := svgSurface
	overBudget.TextureWidth = 2048
	overBudget.TextureHeight = 2048
	overBudget.MaxTexturePixels = HTMLTextureMaxPixels1024
	overPlan := PlanHTMLSurfaceUpload(overBudget)
	if !overPlan.OverBudget || overPlan.SafeCopyExternalImage {
		t.Fatalf("expected over-budget plan to block unsafe upload: %+v", overPlan)
	}

	// GPU-native text/UI quad mode.
	textQuadSurface := HTMLSurface{
		ID:            "score-badge",
		SurfaceWidth:  1.6,
		SurfaceHeight: 0.4,
		TextureWidth:  256,
		TextureHeight: 64,
		Interactive:   true,
		TextQuad: &HTMLTextQuad{
			Text:       "SCORE 9001",
			Color:      "#8de1ff",
			Background: "#09131c",
		},
	}
	textPlan := PlanHTMLSurfaceUpload(textQuadSurface)
	if textPlan.RenderMode != HTMLSurfaceRenderGPUTextQuad || textPlan.UsesForeignObject || !textPlan.SafeCopyExternalImage {
		t.Fatalf("unexpected gpu-text-quad plan: %+v", textPlan)
	}
	atlas, geom, err := BuildHTMLSurfaceTextQuad(textQuadSurface)
	if err != nil {
		t.Fatalf("BuildHTMLSurfaceTextQuad: %v", err)
	}
	if !strings.HasPrefix(atlas.Texture(), TextAtlasScheme+"score-badge#") {
		t.Fatalf("unexpected atlas texture URL: %q", atlas.Texture())
	}
	if len(geom.Positions) != 12 || len(geom.UVs) != 8 || len(geom.Indices) != 6 {
		t.Fatalf("unexpected GPU quad geometry: pos=%d uv=%d idx=%d", len(geom.Positions), len(geom.UVs), len(geom.Indices))
	}

	lowered := lowerHTMLSurface(textQuadSurface)
	if lowered.PointerEvents != "auto" || !strings.Contains(lowered.Markup, "SCORE 9001") {
		t.Fatalf("expected lowered HTMLSurface to synthesize accessible markup and pointerEvents=auto: %+v", lowered)
	}
}

func TestHTMLSurfaceSettingsReachTheBrowser(t *testing.T) {
	lower := func(node Node) HTMLIR {
		ir := Props{Graph: NewGraph(node)}.SceneIR()
		if len(ir.HTML) != 1 {
			t.Fatalf("%T lowers to %d HTML nodes", node, len(ir.HTML))
		}
		return ir.HTML[0]
	}
	panel := lower(HTMLSurface{ID: "panel", Markup: "<b>x</b>", Interactive: true, WheelScroll: true})
	if !panel.Interactive || !panel.WheelScroll || !panel.SingleSided {
		t.Errorf("default panel = %+v", panel)
	}
	if lower(HTMLSurface{Markup: "<b>x</b>", DoubleSided: true}).SingleSided {
		t.Error("a double-sided panel was lowered as one-sided")
	}
	quad := lower(HTMLSurface{ID: "quad", RenderMode: HTMLSurfaceRenderGPUTextQuad, TextQuad: &HTMLTextQuad{Text: "GO", Font: "serif", Weight: "700", CellWidth: 320, CellHeight: 200}})
	if quad.RenderMode != HTMLSurfaceRenderGPUTextQuad || quad.TextQuad == nil || !strings.Contains(quad.HTML, "font-family:serif;font-weight:700") {
		t.Errorf("text quad panel = %+v", quad)
	}
	for _, c := range []struct {
		surface HTMLSurface
		width   int
	}{
		{HTMLSurface{Width: 640, Height: 400}, 640},
		{HTMLSurface{Width: 3, Height: 2}, 512},
	} {
		c.surface.Markup = "<b>x</b>"
		if got := lower(c.surface).TextureWidth; got != c.width {
			t.Errorf("Width %v: texture width = %d, want %d", c.surface.Width, got, c.width)
		}
	}
	portal := lower(HTML{ID: "portal", Mode: HTMLPortal, Selector: "#form"})
	if portal.Selector != "#form" || portal.PointerEvents != "auto" {
		t.Errorf("portal = %+v", portal)
	}
	rotated := lower(HTML{ID: "label", Markup: "x", Target: "body"})
	if rotated.TargetOffset != nil {
		t.Errorf("a missing target has no offset to follow, got %+v", rotated.TargetOffset)
	}
	for _, mode := range []string{"", "auto", HTMLSurfaceRenderGPUTextQuad, "nope"} {
		_, err := Compile(Props{Graph: NewGraph(HTMLSurface{Markup: "x", RenderMode: mode, TextQuad: &HTMLTextQuad{Text: "GO"}})})
		if (mode == "nope") != (err != nil) {
			t.Errorf("render mode %q: error = %v", mode, err)
		}
	}
}

func TestHTMLSurfaceFollowsGroupsAndTargets(t *testing.T) {
	graph := NewGraph(
		Group{Rotation: Euler{Y: math.Pi / 2}, Scale: Vector3{X: 2, Y: 2, Z: 2}, Children: []Node{
			HTMLSurface{ID: "turned", Markup: "x", Position: Vector3{X: 1}, SurfaceWidth: 1.5, SurfaceHeight: 1},
		}},
		Mesh{ID: "body", Geometry: CubeGeometry{Size: 1}, Position: Vector3{Y: 3}},
		HTML{ID: "tag", Markup: "x", Target: "body", Position: Vector3{X: 1}},
	)
	nodes := map[string]HTMLIR{}
	for _, node := range (Props{Graph: graph}).SceneIR().HTML {
		nodes[node.ID] = node
	}
	turned := nodes["turned"]
	for name, pair := range map[string][2]float64{
		"x": {turned.X, 0}, "z": {turned.Z, -2}, "rotationY": {turned.RotationY, math.Pi / 2},
		"width": {turned.SurfaceWidth, 3}, "height": {turned.SurfaceHeight, 2},
	} {
		if math.Abs(pair[0]-pair[1]) > 1e-6 {
			t.Errorf("panel in a group: %s = %v, want %v", name, pair[0], pair[1])
		}
	}
	tag := nodes["tag"]
	if tag.Y != 3 || tag.TargetOffset == nil || *tag.TargetOffset != (Vector3{X: 1}) {
		t.Errorf("anchored node = %+v, offset %v", tag, tag.TargetOffset)
	}
}
