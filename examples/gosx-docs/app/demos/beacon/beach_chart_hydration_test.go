package docs

import (
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/client/bridge"
	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/examples/internal/islandcheck"
	"m31labs.dev/gosx/ir"
	"m31labs.dev/gosx/island/program"
)

func hydrateCoastViews(t testing.TB) (*bridge.Bridge, *vm.Island) {
	t.Helper()
	return islandcheck.HydratePage(t, "CoastViews", "views", `{"View":"shore","Period":"noon"}`)
}

func BenchmarkCoastViews(b *testing.B) {
	b.Run("SharedSignalToggle", func(b *testing.B) {
		client, _ := hydrateCoastViews(b)
		shore := `{"View":"shore","Period":"noon"}`
		glass := `{"View":"glass","Period":"noon"}`
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			state := glass
			if i%2 != 0 {
				state = shore
			}
			if err := client.SetSharedSignalJSON("$blackglass.presentationState", state); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("GlassButtonDispatch", func(b *testing.B) {
		client, views := hydrateCoastViews(b)
		handler := islandcheck.ClickHandler(b, views, "Glass")
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, err := client.DispatchAction("views", handler, "{}"); err != nil {
				b.Fatal(err)
			}
		}
	})
}

func TestCoastViewsMovesCurrentAttribute(t *testing.T) {
	b, views := hydrateCoastViews(t)
	assertCurrent := func(want string) {
		t.Helper()
		var viewsWithCurrent []string
		nodes := views.CurrentTree().Nodes
		for i := range nodes {
			node := &nodes[i]
			if node.Tag != "button" {
				continue
			}
			var label strings.Builder
			for _, childIndex := range node.Children {
				if childIndex >= 0 && childIndex < len(nodes) {
					label.WriteString(nodes[childIndex].Text)
				}
			}
			labelText := label.String()
			for _, attr := range node.Attrs {
				if attr.Name == "data-gosx-event-value" {
					t.Fatalf("view button %q still carries legacy data-gosx-event-value=%q", labelText, attr.Value)
				}
				if attr.Name == "aria-current" {
					if attr.Value != "true" {
						t.Errorf("aria-current on %q = %q, want true or absence", labelText, attr.Value)
					}
					viewsWithCurrent = append(viewsWithCurrent, labelText)
				}
			}
		}
		if len(viewsWithCurrent) != 1 || viewsWithCurrent[0] != want {
			t.Fatalf("current views = %v, want only %q", viewsWithCurrent, want)
		}
	}
	assertCurrent("Shore")
	var patchKinds []vm.PatchKind
	b.SetPatchCallback(func(id, raw string) {
		var patches []vm.PatchOp
		if err := json.Unmarshal([]byte(raw), &patches); err != nil {
			t.Fatal(err)
		}
		for _, patch := range patches {
			if id == "views" && patch.AttrName == "aria-current" {
				patchKinds = append(patchKinds, patch.Kind)
			}
		}
	})
	if err := b.SetSharedSignalJSON("$blackglass.presentationState", `{"View":"glass","Period":"noon"}`); err != nil {
		t.Fatal(err)
	}
	assertCurrent("Glass")
	if len(patchKinds) != 2 || patchKinds[0] == patchKinds[1] ||
		(patchKinds[0] != vm.PatchSetAttr && patchKinds[1] != vm.PatchSetAttr) ||
		(patchKinds[0] != vm.PatchRemoveAttr && patchKinds[1] != vm.PatchRemoveAttr) {
		t.Fatalf("aria-current patches = %v, want one set and one removal", patchKinds)
	}
}

func TestCoastViewsBoundRequests(t *testing.T) {
	b, views := hydrateCoastViews(t)
	revision := 0
	check := func(label, wantView, wantPeriod string, wantReset bool) {
		t.Helper()
		handler := islandcheck.ClickHandler(t, views, label)
		if _, err := b.DispatchAction("views", handler, `{"eventData":"wrong"}`); err != nil {
			t.Fatalf("%s dispatch: %v", label, err)
		}
		revision++
		raw, err := b.GetSharedSignalJSON("$blackglass.presentation")
		if err != nil {
			t.Fatalf("%s presentation: %v", label, err)
		}
		var got struct {
			View     string
			Period   string
			Reset    bool
			Revision int
		}
		if err := json.Unmarshal([]byte(raw), &got); err != nil {
			t.Fatalf("%s unmarshal %s: %v", label, raw, err)
		}
		if got.View != wantView || got.Period != wantPeriod || got.Reset != wantReset || got.Revision != revision {
			t.Errorf("%s: presentation=%+v raw=%s, want View=%q Period=%q Reset=%v Revision=%d", label, got, raw, wantView, wantPeriod, wantReset, revision)
		}
	}
	for _, tc := range []struct{ label, view, period string }{
		{"Shore", "shore", ""},
		{"Glass", "glass", ""},
		{"Overlook", "cliff", ""},
		{"Tide pools", "pools", ""},
		{"Ship view", "ship", ""},
		{"Golden hour", "", "golden-hour"},
		{"Blue hour", "", "blue-hour"},
		{"Midday", "", "noon"},
	} {
		check(tc.label, tc.view, tc.period, false)
	}
	check("Midday", "", "noon", false) // repeat increments Revision again
	if err := b.SetSharedSignalJSON("$blackglass.presentationState", `{"View":"pools","Period":"noon"}`); err != nil {
		t.Fatal(err)
	}
	check("Reset view", "pools", "", true)
}

// Island programs load concurrently. Either chart reader can create the shared
// navigation signal before the renderer publishes its first instrument reading.
func TestBeachChartHydrationOrderPreservesSVGInstruments(t *testing.T) {
	source, err := os.ReadFile("page.gsx")
	if err != nil {
		t.Fatal(err)
	}
	compiled, err := gosx.Compile(source)
	if err != nil {
		t.Fatal(err)
	}
	coordinates := blackglassBeachChartIslandCoordinates()
	if len(coordinates) != 6 {
		t.Fatalf("chart coordinates = %v", coordinates)
	}
	props := map[string]float64{
		"DriftX": coordinates["driftX"], "DriftZ": coordinates["driftZ"],
		"BellX": coordinates["bellX"], "BellZ": coordinates["bellZ"],
		"StarX": coordinates["starglassX"], "StarZ": coordinates["starglassZ"],
	}
	for prop := range props {
		if !strings.Contains(string(source), prop+"={data.chartIslands.") {
			t.Errorf("server-to-island prop %s does not match the typed field name", prop)
		}
	}
	propsJSON, _ := json.Marshal(props)
	programs := map[string][]byte{}
	for i, component := range compiled.Components {
		if component.Name != "CoastChart" && component.Name != "CoastPocket" {
			continue
		}
		lowered, err := ir.LowerIsland(compiled, i)
		if err != nil {
			t.Fatal(err)
		}
		programs[component.Name], err = program.EncodeJSON(lowered)
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(programs) != 2 {
		t.Fatal("chart and pocket island programs are required")
	}
	for _, order := range [][]string{{"CoastChart", "CoastPocket"}, {"CoastPocket", "CoastChart"}} {
		t.Run(order[0]+"First", func(t *testing.T) {
			b := bridge.New()
			defer b.DisposeIsland("CoastChart")
			defer b.DisposeIsland("CoastPocket")
			b.SetPatchCallback(func(id, raw string) {
				if id != "CoastChart" {
					return
				}
				var patches []vm.PatchOp
				if err := json.Unmarshal([]byte(raw), &patches); err != nil {
					t.Fatal(err)
				}
				for _, patch := range patches {
					if (patch.AttrName == "viewBox" || patch.AttrName == "transform") && patch.Text == "0" {
						t.Errorf("hydration emitted invalid SVG %s=%q", patch.AttrName, patch.Text)
					}
				}
			})
			for _, name := range order {
				if err := b.HydrateIsland(name, name, string(propsJSON), programs[name], "json"); err != nil {
					t.Fatal(err)
				}
			}
			reconciler, ok := b.LookupReconciler("CoastChart")
			if !ok {
				t.Fatal("chart island was not hydrated")
			}
			chart := reconciler.(*vm.Island)
			assertMarkers := func() {
				t.Helper()
				var positions [][2]float64
				for _, node := range chart.CurrentTree().Nodes {
					if node.Tag != "circle" {
						continue
					}
					var point [2]float64
					for _, attr := range node.Attrs {
						if attr.Name == "cx" {
							point[0], err = strconv.ParseFloat(attr.Value, 64)
						}
						if attr.Name == "cy" {
							point[1], err = strconv.ParseFloat(attr.Value, 64)
						}
						if err != nil {
							t.Fatal(err)
						}
					}
					positions = append(positions, point)
				}
				want := [][2]float64{{props["DriftX"], props["DriftZ"]}, {props["BellX"], props["BellZ"]}, {props["StarX"], props["StarZ"]}}
				if len(positions) != len(want) {
					t.Fatalf("chart markers = %v", positions)
				}
				for i := range want {
					if positions[i] != want[i] || positions[i] == [2]float64{} {
						t.Errorf("marker %d = %v, want %v", i, positions[i], want[i])
					}
				}
			}
			assertMarkers()
			assertChart := func(wantViewBox, wantTransform string) {
				t.Helper()
				got := map[string]string{}
				for _, node := range chart.CurrentTree().Nodes {
					for _, attr := range node.Attrs {
						if (node.Tag == "svg" && attr.Name == "viewBox") || (node.Tag == "g" && attr.Name == "transform") {
							got[attr.Name] = attr.Value
						}
					}
				}
				if got["viewBox"] != wantViewBox || got["transform"] != wantTransform {
					t.Errorf("chart SVG attributes = %v, want viewBox=%q transform=%q", got, wantViewBox, wantTransform)
				}
			}
			assertChart("-70 -80 160 120", "translate(21 -42)")
			if err := b.SetSharedSignalJSON("$blackglass.navigation", `{"Ready":true,"Held":true,"Sailing":true,"Trim":0,"HelmLabel":"Pilot ship","SailLabel":"Full sail","MapViewBox":"-59 -102 160 120","MapTransform":"translate(21 -42) rotate(60)"}`); err != nil {
				t.Fatal(err)
			}
			assertChart("-59 -102 160 120", "translate(21 -42) rotate(60)")
			if _, err := b.DispatchAction("CoastChart", "survey", `{}`); err != nil {
				t.Fatal(err)
			}
			assertChart("-245 -430 600 480", "translate(21 -42) rotate(60) scale(3)")
			assertMarkers()
			destinations := []struct{ island, svgLabel, buttonLabel string }{
				{"drift-isle", "Plot Drift Isle", "Drift Isle"},
				{"bell-rock", "Plot Bell Rock", "Bell Rock"},
				{"starglass", "Plot Starglass Isle", "Starglass Isle"},
			}
			for _, dest := range destinations {
				if got, want := islandcheck.ClickHandler(t, chart, dest.svgLabel), islandcheck.ClickHandler(t, chart, dest.buttonLabel); got != want {
					t.Errorf("plot %s handlers differ: svg %q vs nav button %q", dest.island, got, want)
				}
			}
			dispatchPlot := func(label, island string) {
				t.Helper()
				handler := islandcheck.ClickHandler(t, chart, label)
				if _, err := b.DispatchAction("CoastChart", handler, "{}"); err != nil {
					t.Fatalf("plot via %q: %v", label, err)
				}
				got, err := b.GetSharedSignalJSON("$blackglass.destination")
				if err != nil || got != `"`+island+`"` {
					t.Fatalf("plot via %q: destination=%s, err=%v, want %q", label, got, err, island)
				}
			}
			for _, dest := range destinations {
				dispatchPlot(dest.svgLabel, dest.island)
			}
			for _, dest := range destinations {
				dispatchPlot(dest.buttonLabel, dest.island)
			}
			// wantTrim nil requires Trim omitted; non-nil (incl. explicit 0) requires Trim present with that value.
			dispatchVesselCommand := func(label, wantAction string, wantRevision int, wantTrim *float64) {
				t.Helper()
				handler := islandcheck.ClickHandler(t, chart, label)
				if _, err := b.DispatchAction("CoastChart", handler, `{"eventData":"wrong"}`); err != nil {
					t.Fatalf("%s dispatch: %v", label, err)
				}
				raw, err := b.GetSharedSignalJSON("$blackglass.vesselCommand")
				if err != nil {
					t.Fatalf("%s vesselCommand: %v", label, err)
				}
				var got struct {
					Action   string
					Trim     *float64
					Revision int
				}
				if err := json.Unmarshal([]byte(raw), &got); err != nil {
					t.Fatalf("%s unmarshal %s: %v", label, raw, err)
				}
				trimOK := (wantTrim == nil && got.Trim == nil) || (wantTrim != nil && got.Trim != nil && *got.Trim == *wantTrim)
				if got.Action != wantAction || got.Revision != wantRevision || !trimOK {
					t.Errorf("%s: vesselCommand=%s got Action=%q Trim=%v Revision=%d, want Action=%q Trim=%v Revision=%d", label, raw, got.Action, got.Trim, got.Revision, wantAction, wantTrim, wantRevision)
				}
			}
			trimPtr := func(v float64) *float64 { return &v }
			dispatchVesselCommand("Pilot ship", "helm", 1, nil)
			dispatchVesselCommand("Release course", "release-course", 2, nil)
			hiddenForLabel := func(label string) bool {
				t.Helper()
				nodes := chart.CurrentTree().Nodes
				for i := range nodes {
					node := &nodes[i]
					if node.Tag != "button" {
						continue
					}
					for _, childIndex := range node.Children {
						if childIndex < 0 || childIndex >= len(nodes) || nodes[childIndex].Text != label {
							continue
						}
						for _, attr := range node.Attrs {
							if attr.Name == "hidden" && attr.Value != "false" {
								return true
							}
						}
						return false
					}
				}
				t.Fatalf("button %q not found in chart tree", label)
				return false
			}
			assertSailHidden := func(fullHidden, lowerHidden bool) {
				t.Helper()
				if got := hiddenForLabel("Full sail"); got != fullHidden {
					t.Errorf("Full sail hidden = %v, want %v", got, fullHidden)
				}
				if got := hiddenForLabel("Lower sail"); got != lowerHidden {
					t.Errorf("Lower sail hidden = %v, want %v", got, lowerHidden)
				}
			}
			setTrim := func(trim float64) {
				t.Helper()
				raw := `{"Ready":true,"Held":true,"Sailing":true,"Trim":` + strconv.FormatFloat(trim, 'f', -1, 64) + `,"HelmLabel":"Pilot ship","SailLabel":"Full sail","MapViewBox":"-59 -102 160 120","MapTransform":"translate(21 -42) rotate(60)"}`
				if err := b.SetSharedSignalJSON("$blackglass.navigation", raw); err != nil {
					t.Fatal(err)
				}
			}
			assertSailHidden(false, true)
			dispatchVesselCommand("Full sail", "trim", 3, trimPtr(1))
			setTrim(1)
			assertSailHidden(true, false)
			dispatchVesselCommand("Lower sail", "trim", 4, trimPtr(0))
			setTrim(0)
			assertSailHidden(false, true)
			dispatchVesselCommand("Full sail", "trim", 5, trimPtr(1))
			setTrim(1)
			assertSailHidden(true, false)
			pocketReconciler, ok := b.LookupReconciler("CoastPocket")
			if !ok {
				t.Fatal("pocket island was not hydrated")
			}
			pocket := pocketReconciler.(*vm.Island)
			dispatchPocket := func(label, want string) {
				t.Helper()
				handler := islandcheck.ClickHandler(t, pocket, label)
				if _, err := b.DispatchAction("CoastPocket", handler, `{}`); err != nil {
					t.Fatalf("pocket %q dispatch: %v", label, err)
				}
				got, err := b.GetSharedSignalJSON("$blackglass.pocket")
				if err != nil || got != want {
					t.Fatalf("pocket via %q: $blackglass.pocket=%s, err=%v, want %s", label, got, err, want)
				}
			}
			dispatchPocket("Game Boy", "true")
			dispatchPocket("Put away · Esc", "false")
		})
	}
}

func BenchmarkCoastSailDispatch(b *testing.B) {
	client, chart := islandcheck.HydratePage(b, "CoastChart", "CoastChart", `{}`)
	fullSail := islandcheck.ClickHandler(b, chart, "Full sail")
	lowerSail := islandcheck.ClickHandler(b, chart, "Lower sail")
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		handler := fullSail
		if i%2 != 0 {
			handler = lowerSail
		}
		if _, err := client.DispatchAction("CoastChart", handler, "{}"); err != nil {
			b.Fatal(err)
		}
	}
}
