package main

import "math"

type point struct{ x, y, z float64 }

func minus(a, b point) point {
	return point{a.x - b.x, a.y - b.y, a.z - b.z}
}

type meshData struct {
	positions, normals, uvs []float64
	indices                 []int32
}

// parametric appends a regular surface with normals estimated from its two
// tangents. Surface callbacks accept nearby coordinates for border normals.
func (mesh *meshData) parametric(cols, rows int, uvScale [2]float64, surface func(u, v float64) point) {
	offset := int32(len(mesh.positions) / 3)
	for row := 0; row <= rows; row++ {
		v := float64(row) / float64(rows)
		for col := 0; col <= cols; col++ {
			u := float64(col) / float64(cols)
			p := surface(u, v)
			du := minus(surface(u+.0001, v), surface(u-.0001, v))
			dv := minus(surface(u, v+.0001), surface(u, v-.0001))
			n := point{du.y*dv.z - du.z*dv.y, du.z*dv.x - du.x*dv.z, du.x*dv.y - du.y*dv.x}
			length := math.Sqrt(n.x*n.x + n.y*n.y + n.z*n.z)
			if length < 1e-15 {
				n, length = point{0, 0, 1}, 1
			}
			mesh.positions = append(mesh.positions, p.x, p.y, p.z)
			mesh.normals = append(mesh.normals, n.x/length, n.y/length, n.z/length)
			mesh.uvs = append(mesh.uvs, u*uvScale[0], v*uvScale[1])
			if row < rows && col < cols {
				a := offset + int32(row*(cols+1)+col)
				b := a + int32(cols+1)
				mesh.indices = append(mesh.indices, a, a+1, b, a+1, b+1, b)
			}
		}
	}
}

func labelFace(x, y, z, width, height, slant float64) meshData {
	var mesh meshData
	mesh.parametric(1, 1, [2]float64{1, 1}, func(u, v float64) point {
		return point{x + width*u, y + height*v, z - slant*v}
	})
	// Texture rows start at the top of the face.
	for i := 1; i < len(mesh.uvs); i += 2 {
		mesh.uvs[i] = 1 - mesh.uvs[i]
	}
	return mesh
}

func desertModel() *museumModel {
	m := newMuseumModel()
	sand := m.texture("dune grit", rockAlbedo(384, dune), false)
	strata := m.texture("mesa strata", rockAlbedo(384, sandstone), false)
	normals := m.texture("erosion ridges", rockNormal(192, sandstone), true)
	sandMat := m.material("Sand and dust", [4]float64{1, 1, 1, 1}, .95, 0, sand, -1)
	stone := m.material("Oxide-rich sandstone", [4]float64{.88, .79, .68, 1}, .84, 0, strata, normals)
	scrub := m.material("Dry sage", [4]float64{.20, .24, .10, 1}, .92, 0, -1, -1)
	var ground meshData
	ground.parametric(72, 52, [2]float64{24, 20}, func(u, v float64) point {
		x, z := (u-.5)*194, 37-v*142
		return point{x, sandHeight(x, z), z}
	})
	m.add(ground, sandMat)

	var cliffs meshData
	for _, rock := range []struct {
		x, z, width, depth, height float64
	}{
		{-25, -13, 12, 9, 8.6}, {-38, -29, 15, 14, 13}, {-57, -46, 18, 17, 11.8},
		{-8, -49, 24, 12, 11.6}, {20, -55, 19, 18, 14.5}, {36, -31, 13, 11, 14},
		{23, -11, 7, 9.2, 7.1}, {-13, 3.8, 3.2, 2.6, 2.55}, {12, 5.5, 3.8, 3, 2.8},
		{-7.5, 11, 1.3, 1.9, .96}, {8, 8, 1.5, 1.3, 1.1}, {-8.5, 18, 2.9, 3.1, 1.35},
	} {
		base := sandHeight(rock.x, rock.z) - .45
		cliffs.parametric(26, 12, [2]float64{3, 1}, func(u, v float64) point {
			a := 2 * math.Pi * u
			wall := math.Min(1, v/.89)
			falloff := 1 - .38*wall - .19*math.Sqrt(math.Max(0, wall))
			falloff *= 1 - .99*math.Max(0, (v-.89)/.11)
			strata := .026*math.Sin(wall*70+a) + .038*math.Sin(wall*27+4*a)
			silhouette := 1 + .14*math.Sin(3*a+rock.x) + .09*math.Cos(7*a+2*wall) + strata
			return point{
				rock.x + rock.width*falloff*silhouette*math.Cos(a) + .11*wall*rock.width,
				base + rock.height*wall + .032*rock.height*wall*math.Sin(3*a+rock.z),
				rock.z - rock.depth*falloff*silhouette*math.Sin(a),
			}
		})
	}
	m.add(cliffs, stone)

	var plants meshData
	for i := range 38 {
		x := (8.2 + float64(i%9)*.93) * (1 - float64(i%2)*2)
		z := -2 + float64((i*37)%121)*.20
		base := sandHeight(x, z)
		for j := range 6 {
			angle := float64(j)*2.4 + float64(i)
			height := .19 + .12*math.Abs(math.Sin(angle))
			plants.parametric(1, 3, [2]float64{1, 1}, func(u, v float64) point {
				spread := (u - .5) * .075 * (1 - v*.94)
				bend := .24 * v * v
				return point{x + bend*math.Cos(angle) + spread*math.Sin(angle), base + height*v, z + bend*math.Sin(angle) - spread*math.Cos(angle)}
			})
		}
	}
	m.materials[scrub]["doubleSided"] = true
	m.add(plants, scrub)
	nameplate := m.texture("museum entrance sign", signTexture(), false)
	paint := m.material("Painted entrance sign", [4]float64{1, 1, 1, 1}, .88, 0, nameplate, -1)
	m.add(labelFace(-6.50, 3.57, .313, 3.94, .985, 0), paint)
	return m
}

func sandHeight(x, z float64) float64 {
	edge := math.Min(1, math.Max(0, (math.Abs(x)-6)/15))
	edge = math.Max(edge, math.Min(1, math.Max(0, (-z-14)/10)))
	return -.22 + edge*(.90*math.Sin(.12*x-.17*z)+.62*math.Cos(.27*x+.10*z)+.28*math.Sin(.49*z-.31*x))
}

func fossilModel() *museumModel {
	m := newMuseumModel()
	calcite := m.texture("fossil calcite albedo", rockAlbedo(512, fossil), false)
	pores := m.texture("mineral surface relief", rockNormal(256, fossil), true)
	rock := m.texture("fossil matrix", rockAlbedo(384, shale), false)
	label := m.texture("ammonite exhibit label", fossilLabel(), false)
	shell := m.material("Mineralized shell", [4]float64{1, 1, 1, 1}, .52, .03, calcite, pores)
	matrix := m.material("Split shale", [4]float64{.73, .70, .67, 1}, .83, 0, rock, -1)
	printed := m.material("Enamel exhibit label", [4]float64{1, 1, 1, 1}, .78, 0, label, -1)
	var ammonite, shaleBed meshData
	// The older whorls start at the center. Each chamber adds volume toward
	// the final opening. The ribs follow the sweep of the shell.
	ammonite.parametric(216, 28, [2]float64{4, 2}, func(u, v float64) point {
		angle := -1.02 + (u-1)*math.Pi*5.16
		cross := 2 * math.Pi * v
		radius := .112 * math.Exp(2.42*u)
		rib := math.Pow(.5+.5*math.Cos(2*math.Pi*77*u+1.35*math.Sin(cross)), 3)
		whorl := radius * (.37 + .055*rib)
		outer := radius + whorl*math.Cos(cross)
		return point{-.05 + outer*math.Cos(angle), 2.44 + outer*math.Sin(angle), .64 + .67*whorl*math.Sin(cross)}
	})
	m.add(ammonite, shell)

	shaleBed.parametric(64, 10, [2]float64{3, 2}, func(u, v float64) point {
		a := -2 * math.Pi * u
		r := v * (.93 + .043*math.Sin(7*a) + .025*math.Cos(13*a))
		x, y := 1.67*r*math.Cos(a), 1.42*r*math.Sin(a)
		bulge := .15*math.Sin(math.Pi*v) + .048*math.Sin(21*x-7*y)*math.Cos(10*y)
		return point{x, 2.38 + y, .36 + bulge}
	})
	m.add(shaleBed, matrix)

	m.add(labelFace(-1.6, .97, 1.10, 1.09, .29, .14), printed)
	return m
}
