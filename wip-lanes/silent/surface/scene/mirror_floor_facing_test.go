package scene

import "testing"

// A plane already lies flat and faces up. Rotating a floor a quarter turn
// stands it upright, where a camera above sees no floor and no reflection.
func TestFloorsLieFlatAndTheMirrorIsNamed(t *testing.T) {
	var props Props
	floor := EnableMirrorFloor(&props, MirrorFloorOptions{})
	flat := func(name string, mesh Mesh) {
		t.Helper()
		if mesh.Rotation != (Euler{}) {
			t.Errorf("%s is rotated by %+v", name, mesh.Rotation)
		}
	}
	flat("MirrorFloor", floor)
	flat("ContactShadow", ContactShadow(ContactShadowOptions{}))
	if got := props.Environment.PlanarReflector.MirrorNode; got != floor.ID {
		t.Errorf("MirrorNode = %q, want the floor %q", got, floor.ID)
	}

	found := map[string]bool{}
	flagship := NewFlagshipShowroom().Build()
	staged := New().Stage(StageShowroom).Build()
	for _, built := range []Props{flagship, staged} {
		for _, node := range built.Graph.Nodes {
			mesh, ok := node.(Mesh)
			if !ok {
				continue
			}
			switch mesh.ID {
			case "__gosx_flagship_mirror_floor", "__gosx_stage_ground":
				found[mesh.ID] = true
				flat(mesh.ID, mesh)
			}
		}
	}
	if len(found) != 2 {
		t.Fatalf("floors found: %v", found)
	}
	mirror := flagship.Environment.PlanarReflector
	if mirror == nil || mirror.MirrorNode != "__gosx_flagship_mirror_floor" {
		t.Errorf("the flagship mirror = %+v, want its mirror floor named", mirror)
	}

	// A material that leaves Wireframe unset draws as lines in the browser; the
	// cyclorama is a surface.
	material, ok := CycloramaFloor(CycloramaOptions{}).Material.(StandardMaterial)
	if !ok || material.Wireframe == nil || *material.Wireframe {
		t.Errorf("the cyclorama material must be solid, got %+v", material.Wireframe)
	}
}
