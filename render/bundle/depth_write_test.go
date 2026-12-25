package bundle

import (
	"testing"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/gpu/headless"
)

func TestDepthWriteDecidesWhatAMeshHides(t *testing.T) {
	on, off := true, false
	writes := func(mesh engine.RenderInstancedMesh, option *bool) engine.RenderInstancedMesh {
		mesh.DepthWrite = option
		return mesh
	}
	red, blue := [3]uint8{255, 0, 0}, [3]uint8{0, 0, 255}
	materials := append(overlayColors[:4:4], engine.RenderMaterial{Kind: "flat", Color: "#0000ff", Opacity: 0.5, BlendMode: "additive"})
	look := func(meshes ...engine.RenderInstancedMesh) [3]uint8 {
		t.Helper()
		return lookFrame(t, engine.RenderEnvironment{ToneMapping: "none"}, nil, materials, meshes...)
	}
	// The mesh in front is opaque, the one behind draws later because it blends.
	front, behind := lookBox("front", 2, 1, 1), lookBox("behind", 3, 1, -2)
	painted := look(behind, writes(front, &off))
	for name, option := range map[string]*bool{"by default": nil, "turned on": &on} {
		if got := look(behind, writes(front, option)); got != blue {
			t.Errorf("%s an opaque mesh shows %v, want %v alone", name, got, blue)
		}
	}
	if painted[0] < 90 || painted[2] < 90 {
		t.Errorf("without depth the pane behind paints over the mesh, got %v", painted)
	}
	// Two opaque ones: the one without depth comes last, and still tests depth.
	if got := look(writes(lookBox("front", 0, 1, 1), &off), lookBox("behind", 2, 1, -2)); got != red {
		t.Errorf("a mesh in front without depth shows %v, want %v", got, red)
	}
	if got := look(writes(lookBox("behind", 0, 1, -2), &off), lookBox("front", 2, 1, 1)); got != blue {
		t.Errorf("a mesh behind without depth shows %v, want %v", got, blue)
	}
	// A pane in front, and an additive one behind that draws later.
	pane, glow := lookBox("pane", 3, 1, 1), lookBox("glow", 4, 1, -2)
	alone, both := look(pane), look(glow, pane)
	for name, option := range map[string]*bool{"by default": nil, "turned off": &off} {
		if got := look(glow, writes(pane, option)); got != both || got == alone {
			t.Errorf("%s a pane shows %v, want %v with the glow behind it", name, got, both)
		}
	}
	if got := look(glow, writes(pane, &on)); got != alone {
		t.Errorf("a pane that writes depth shows %v, want %v without the glow", got, alone)
	}
}

// TestDepthWriteOfObjects draws the same cases with world-space triangles.
func TestDepthWriteOfObjects(t *testing.T) {
	on, off := true, false
	look := func(near, far int, option *bool) [3]uint8 {
		t.Helper()
		const size = 16
		device, surface := headless.New(size, size)
		r, err := New(Config{Device: device, Surface: surface, SRGBColors: true})
		if err != nil {
			t.Fatal(err)
		}
		defer r.Destroy()
		b := engine.RenderBundle{
			Background:  "#000000",
			Camera:      engine.RenderCamera{Mode: "orthographic", Z: 5, Left: -2, Right: 2, Bottom: -2, Top: 2, Near: 0.1, Far: 10},
			Environment: engine.RenderEnvironment{ToneMapping: "none"},
			Materials:   append(overlayColors[:4:4], engine.RenderMaterial{Kind: "flat", Color: "#0000ff", Opacity: 0.5, BlendMode: "additive"}),
		}
		for i, z := range []float64{1, -2} {
			b.Objects = append(b.Objects, engine.RenderObject{ID: []string{"near", "far"}[i], Kind: "mesh", MaterialIndex: []int{near, far}[i], VertexOffset: i * 3, VertexCount: 3,
				Bounds: engine.RenderBounds{MinX: -2, MaxX: 2, MinY: -2, MaxY: 2, MinZ: z, MaxZ: z}})
			b.WorldPositions = append(b.WorldPositions, -2, -2, z, 2, -2, z, 0, 2, z)
			b.WorldNormals = append(b.WorldNormals, 0, 0, 1, 0, 0, 1, 0, 0, 1)
		}
		b.Objects[0].DepthWrite = option
		if err := r.Frame(b, size, size, 0); err != nil {
			t.Fatal(err)
		}
		c := device.Framebuffer().RGBAAt(size/2, size/2)
		return [3]uint8{c.R, c.G, c.B}
	}
	const solid, pane, glow = 2, 3, 4 // places in the materials
	if hidden, painted := look(solid, pane, nil), look(solid, pane, &off); hidden != [3]uint8{0, 0, 255} || painted[0] < 90 {
		t.Errorf("an opaque object shows %v by default and %v without depth", hidden, painted)
	}
	if got := look(0, 1, &off); got != [3]uint8{255, 0, 0} {
		t.Errorf("an object in front without depth shows %v, want red", got)
	}
	if added, hidden := look(pane, glow, nil), look(pane, glow, &on); added[2] < 90 || hidden[2] != 0 {
		t.Errorf("a pane shows %v by default and %v with depth", added, hidden)
	}
}
