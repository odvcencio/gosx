package eulerian

import "m31labs.dev/gosx/scene"

func fluidApparatus(baffle scene.Vector3) []scene.Node {
	const width, height, depth = tankWidth, tankHeight, tankDepth
	const rail = .024
	steel := scene.StandardMaterial{Color: "#273943", Roughness: .36, Metalness: .65}
	edge := scene.StandardMaterial{Color: "#5c8793", Roughness: .29, Metalness: .35, Emissive: .08}
	liquid := scene.StandardMaterial{
		Color: "#478c94", Roughness: .22, Opacity: scene.Float(.12), BlendMode: scene.BlendAlpha,
	}
	glass := scene.FlatMaterial{Color: "#588590", Opacity: scene.Float(.12), BlendMode: scene.BlendAlpha}
	nodes := []scene.Node{
		scene.DirectionalLight{ID: "overhead", Color: "#d4ebe7", Intensity: 1.65, Direction: scene.Vec3(-.45, -.9, -.35)},
		scene.DirectionalLight{ID: "rim", Color: "#93dafe", Intensity: 1.35, Direction: scene.Vec3(.48, -.2, .65)},
		scene.Mesh{
			ID: "basin", Geometry: scene.BoxGeometry{Width: width + .18, Height: .13, Depth: depth + .18},
			Position: scene.Vec3(0, -.067, 0),
			Material: scene.StandardMaterial{Color: "#101e27", Roughness: .47, Metalness: .26},
		},
		scene.Mesh{
			ID: "water-surface", Geometry: scene.BoxGeometry{Width: width, Height: .008, Depth: depth},
			Position: scene.Vec3(0, height, 0), Material: liquid, DepthWrite: scene.Bool(false),
		},
		scene.Mesh{
			ID: "glass-back", Geometry: scene.BoxGeometry{Width: width, Height: height, Depth: .008},
			Position: scene.Vec3(0, height/2, -depth/2), Material: glass, DepthWrite: scene.Bool(false),
		},
		scene.Mesh{
			ID: "glass-side", Geometry: scene.BoxGeometry{Width: .008, Height: height, Depth: depth},
			Position: scene.Vec3(-width/2, height/2, 0), Material: glass, DepthWrite: scene.Bool(false),
		},
		scene.Mesh{
			ID: "pressure-baffle", Position: baffle, Material: steel,
			Geometry: scene.BoxGeometry{
				Width:  float64(baffleHigh[0]-baffleLow[0]) * cellWidth,
				Height: float64(baffleHigh[1]-baffleLow[1]) * cellWidth,
				Depth:  float64(baffleHigh[2]-baffleLow[2]) * cellWidth,
			},
		},
		scene.Mesh{
			ID: "inlet-trim", Geometry: scene.CylinderGeometry{RadiusTop: .235, RadiusBottom: .235, Height: .03, Segments: 36},
			Position: scene.Vec3(-.12, .005, .06), Material: edge,
		},
		scene.Mesh{
			ID: "inlet", Geometry: scene.CylinderGeometry{RadiusTop: .19, RadiusBottom: .19, Height: .014, Segments: 36},
			Position: scene.Vec3(-.12, .018, .06), Material: steel,
		},
		scene.Mesh{
			ID: "baffle-crossbar", Geometry: scene.BoxGeometry{Width: width + rail, Height: .035, Depth: .05},
			Position: scene.Vec3(0, height+.016, baffle.Z), Material: steel,
		},
	}
	for ix, sx := range []float64{-1, 1} {
		for iz, sz := range []float64{-1, 1} {
			nodes = append(nodes, scene.Mesh{
				ID: tankCornerIDs[ix][iz], Geometry: scene.BoxGeometry{Width: rail, Height: height, Depth: rail},
				Position: scene.Vec3(sx*width/2, height/2, sz*depth/2), Material: edge,
			})
		}
		nodes = append(nodes,
			scene.Mesh{
				ID: tankSideIDs[ix], Geometry: scene.BoxGeometry{Width: rail, Height: rail, Depth: depth},
				Position: scene.Vec3(sx*width/2, height, 0), Material: edge,
			},
			scene.Mesh{
				ID: tankEndIDs[ix], Geometry: scene.BoxGeometry{Width: width, Height: rail, Depth: rail},
				Position: scene.Vec3(0, height, sx*depth/2), Material: edge,
			},
			scene.Mesh{
				ID: baffleHangIDs[ix], Geometry: scene.CylinderGeometry{RadiusTop: .016, RadiusBottom: .016, Height: height - baffle.Y, Segments: 12},
				Position: scene.Vec3(baffle.X+sx*.34, (height+baffle.Y)/2, baffle.Z), Material: edge,
			},
		)
	}
	return nodes
}

var (
	tankCornerIDs = [2][2]string{{"tank-corner-a", "tank-corner-b"}, {"tank-corner-c", "tank-corner-d"}}
	tankSideIDs   = [2]string{"tank-left", "tank-right"}
	tankEndIDs    = [2]string{"tank-back", "tank-front"}
	baffleHangIDs = [2]string{"baffle-hanger-left", "baffle-hanger-right"}
)
