package preview

import (
	"math"
	"slices"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// drawnRecords leaves out what the browser runtime does not draw either: hidden
// meshes and models, and the levels of detail that are not made for the distance to
// the camera. The caller keeps its records.
func drawnRecords(ir scene.SceneIR, groups map[string][16]float64, camera engine.RenderCamera) scene.SceneIR {
	distance := func(x, y, z float64) float64 {
		x, y, z = x-camera.X, y-camera.Y, z-camera.Z
		return math.Sqrt(float64(x*x) + float64(y*y) + float64(z*z))
	}
	inBand := func(band scene.LODBandIR, x, y, z float64) bool {
		if band.LODGroup == "" {
			return true
		}
		if at := band.LODCenter; at != nil {
			x, y, z = at[0], at[1], at[2]
		}
		d := distance(x, y, z)
		return d+0.0001 >= band.LODMinDistance && (band.LODMaxDistance <= 0 || d < band.LODMaxDistance)
	}

	levels := map[string]*detailLevels{}
	meet := func(o *scene.ObjectIR) {
		group := strings.TrimSpace(o.LODGroup)
		if group == "" {
			return
		}
		if levels[group] == nil {
			x, y, z := o.X, o.Y, o.Z
			for _, m := range [][]float64{o.ParentMatrix, groupMatrix(groups, o.ParentNode)} {
				if len(m) == 16 {
					p := transformPoint(m, [3]float64{x, y, z})
					x, y, z = p[0], p[1], p[2]
				}
			}
			levels[group] = &detailLevels{distance: distance(x, y, z), level: -1}
		}
		levels[group].meet(o)
	}
	for i := range ir.Objects {
		meet(&ir.Objects[i])
	}
	for i := range ir.Models {
		meet(&ir.Models[i].ObjectIR)
	}
	hidden := func(o *scene.ObjectIR) bool {
		if o.Visible != nil && !*o.Visible {
			return true
		}
		group := levels[strings.TrimSpace(o.LODGroup)]
		return group != nil && group.level != max(0, o.LODLevel)
	}

	ir.Objects = without(ir.Objects, hidden)
	ir.Models = without(ir.Models, func(m *scene.ModelIR) bool { return hidden(&m.ObjectIR) })
	ir.InstancedMeshes = without(ir.InstancedMeshes, func(m *scene.InstancedMeshIR) bool {
		return !inBand(scene.LODBandIR{LODGroup: m.LODGroup, LODMinDistance: m.LODMinDistance, LODMaxDistance: m.LODMaxDistance}, m.X, m.Y, m.Z)
	})
	ir.InstancedGLBMeshes = without(ir.InstancedGLBMeshes, func(m *scene.InstancedGLBMeshIR) bool {
		return m.Visible != nil && !*m.Visible || !inBand(m.LODBandIR, 0, 0, 0)
	})
	ir.Points = without(ir.Points, func(p *scene.PointsIR) bool { return !inBand(p.LODBandIR, p.X, p.Y, p.Z) })
	ir.ComputeParticles = without(ir.ComputeParticles, func(p *scene.ComputeParticlesIR) bool { return !inBand(p.LODBandIR, 0, 0, 0) })
	ir.Labels = without(ir.Labels, func(l *scene.LabelIR) bool { return !inBand(l.LODBandIR, l.X, l.Y, l.Z) })
	ir.Sprites = without(ir.Sprites, func(s *scene.SpriteIR) bool { return !inBand(s.LODBandIR, s.X, s.Y, s.Z) })
	ir.Lights = without(ir.Lights, func(l *scene.LightIR) bool { return !inBand(l.LODBandIR, l.X, l.Y, l.Z) })
	return ir
}

// detailLevels finds the level of one group of meshes and models. The first record
// says how far away the group is.
type detailLevels struct {
	distance float64
	level    int // -1 when no level is made for the distance
	start    float64
	seen     []int
}

func (g *detailLevels) meet(o *scene.ObjectIR) {
	level, start := max(0, o.LODLevel), max(0, o.LODMinDistance)
	if slices.Contains(g.seen, level) {
		return
	}
	g.seen = append(g.seen, level)
	// Nearer than the first level still shows the first level.
	nearest := len(g.seen) == 1 && level == 0 && g.distance < start
	if (g.distance+0.0001 < start && !nearest) || (o.LODMaxDistance > 0 && g.distance >= o.LODMaxDistance) {
		return
	}
	if g.level < 0 || start >= g.start || g.distance+0.0001 < g.start {
		g.level, g.start = level, start
	}
}

func groupMatrix(groups map[string][16]float64, id string) []float64 {
	if m, ok := groups[id]; ok {
		return m[:]
	}
	return nil
}

// without returns records itself when nothing leaves.
func without[T any](records []T, leaves func(*T) bool) []T {
	for i := range records {
		if !leaves(&records[i]) {
			continue
		}
		kept := slices.Clone(records[:i])
		for j := i + 1; j < len(records); j++ {
			if !leaves(&records[j]) {
				kept = append(kept, records[j])
			}
		}
		return kept
	}
	return records
}
