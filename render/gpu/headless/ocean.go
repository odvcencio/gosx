package headless

import (
	"math"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/internal/skymodel"
	"m31labs.dev/gosx/render/gpu"
)

// oceanVectors is the length of the array in the uniform of oceanWGSL.
const oceanVectors = 38

// ocean holds the uniform of oceanWGSL in render/bundle/ocean.go.
type ocean struct {
	viewProj [16]float32
	p        [oceanVectors][4]float32
	sky      skymodel.Terms
	clouds   cloudLayer
	seabed   textureBinding
	waves    *seaWaves  // of a sea with a spectrum
	mirror   *seaMirror // of a sea with reflections
}

// drawOcean is the CPU copy of oceanWGSL, for both surfaces.
func (r *RenderPassEncoder) drawOcean() {
	target, ok := r.colorRasterTarget()
	group := r.bindGroups[0]
	if !ok || group == nil || len(group.desc.Entries) == 0 {
		return
	}
	if targets := r.pipeline.desc.Fragment.Targets; len(targets) < 2 || targets[1].WriteMask&gpu.ColorWriteRed == 0 {
		target.id = nil // a click goes through the water
	}
	uniform, ok := group.desc.Entries[0].Buffer.(*Buffer)
	if !ok || uniform == nil || len(uniform.data) < 64+oceanVectors*16 {
		return
	}
	sea := ocean{viewProj: readMat4At(uniform, 0)}
	for i := range sea.p {
		sea.p[i] = readVec4At(uniform.data, 64+16*i)
	}
	for _, entry := range group.desc.Entries {
		if view, ok := entry.TextureView.(*TextureView); ok && entry.Binding == 2 {
			sea.seabed = textureBinding{tex: view.owner, layer: view.layer, clamped: true}
		}
	}

	if r.pipeline.desc.Label == "bundle.ocean.waves" {
		if sea.waves = seaWavesOf(r.bindGroups[1]); sea.waves == nil {
			return
		}
	}

	sea.mirror = seaMirrorOf(group, vec64(sea.p[7]), sea.p[7][3] != 0)

	// The sky functions read their part of the uniform of the sky.
	var sky skyBlock
	copy(sky[7:11], sea.p[28:32])
	sky[3][3], sky[14], sky[15] = sea.p[37][0], sea.p[35], sea.p[36]
	sky[16], sky[17], sky[18] = sea.p[32], sea.p[33], sea.p[7]
	sea.sky = physicalSky(&sky)
	sea.sky.DiskCos = 2
	sea.clouds = cloudsOf(&sky, sea.sky)

	triangles, pixels := sea.triangles(target)
	inRows(target.height, pixels, func(first, step int) {
		rows := target
		rows.firstRow, rows.rowStep = first, step
		for i := range triangles {
			sea.fill(rows, &triangles[i])
		}
	})
}

// noSeabed is the height of the floor of a deep sea.
const noSeabed = -1e4

// floor and shore read the image of the seabed: the height of the floor, and how far the
// waterline is, which is negative on land.
func (o *ocean) floor(x, z float64) float64 {
	texel, ok := o.seabedAt(x, z)
	if !ok {
		return noSeabed
	}
	low, high := float64(o.p[6][0]), float64(o.p[6][1])
	if o.p[6][2] > 1.5 {
		s := float64(2*float64(texel[0])) - 1
		return float64(s*math.Abs(s)*high) + low
	}
	return float64(low*(1-float64(texel[0]))) + float64(high*float64(texel[0]))
}

func (o *ocean) shore(x, z float64) float64 {
	if o.p[23][0] <= 0 {
		return -noSeabed
	}
	texel, ok := o.seabedAt(x, z)
	if !ok {
		return -noSeabed
	}
	return float64((0.5 - float64(texel[1])) * 2 * float64(o.p[23][0]))
}

func (o *ocean) seabedAt(x, z float64) ([3]float32, bool) {
	if o.p[6][2] < 0.5 {
		return [3]float32{}, false
	}
	low, high := [2]float64{float64(o.p[5][0]), float64(o.p[5][1])}, [2]float64{float64(o.p[5][2]), float64(o.p[5][3])}
	u, v := (x-low[0])/(high[0]-low[0]), (z-low[1])/(high[1]-low[1])
	if !(u >= 0 && v >= 0 && u <= 1 && v <= 1) {
		return [3]float32{}, false
	}
	return o.seabed.sampleOneLevel(float32(u), float32(v), 0), true
}

// triangles returns the grid around the camera in the order of the shader, and the
// pixels of the boxes around them. A corner keeps the jacobian, the crest and the
// depth of the wave in its color.
func (o *ocean) triangles(target rasterTarget) (out [][3]rasterVertex, pixels int) {
	rings, segments := int(o.p[8][0]), int(o.p[8][1])
	corners := make([]clipVertex, (rings+1)*(segments+1))
	inRows(rings+1, len(corners), func(first, step int) {
		for ring := first; ring <= rings; ring += step {
			for segment := range segments + 1 {
				corners[ring*(segments+1)+segment] = o.corner(ring, segment, segments)
			}
		}
	})
	var scratch [4]clipVertex
	add := func(a, b, c clipVertex) {
		poly := clipTriangleNearPlane([3]clipVertex{a, b, c}, scratch[:0])
		for i := 1; i+1 < len(poly); i++ {
			var triangle [3]rasterVertex
			ok := true
			for j, v := range [3]clipVertex{poly[0], poly[i], poly[i+1]} {
				x, y, depth, good := projectClip(v.clip, target.width, target.height)
				ok = ok && good
				triangle[j] = rasterVertex{x: x, y: y, depth: depth, invW: 1 / v.clip[3], color: v.color, world: v.world, normal: v.normal, uv: v.uv}
			}
			if !ok {
				continue
			}
			if x0, y0, x1, y1 := triangleBox(target, &triangle); x1 >= x0 && y1 >= y0 {
				pixels += (x1 - x0 + 1) * (y1 - y0 + 1)
				out = append(out, triangle)
			}
		}
	}
	for ring := range rings {
		for segment := range segments {
			at := ring*(segments+1) + segment
			near, nearNext, far, farNext := corners[at], corners[at+1], corners[at+segments+1], corners[at+segments+2]
			add(near, far, nearNext)
			add(far, farNext, nearNext)
		}
	}
	return out, pixels
}

// corner is vertexMain of the shader.
func (o *ocean) corner(ring, segment, segments int) clipVertex {
	r := float64(float64(o.p[8][2]) * (det.Exp(float64(float64(o.p[8][3])*float64(ring))) - 1))
	sin, cos := det.Sincos(float64(float64(segment) / float64(segments) * 6.28318530718))
	x := float64(math.Floor(float64(o.p[7][0])*0.5)*2) + float64(r*cos)
	z := float64(math.Floor(float64(o.p[7][2])*0.5)*2) + float64(r*sin)
	level, time := float64(o.p[0][0]), float64(o.p[0][2])
	depth := level - o.floor(x, z)
	world, amplitude := [3]float64{x, level, z}, 0.0
	along, across := [3]float64{1, 0, 0}, [3]float64{0, 0, 1}
	waves := int(o.p[6][3])
	if o.waves != nil {
		growth := float64(o.p[8][3])
		spacing := math.Max(float64(float64(o.p[8][2])*growth*det.Exp(float64(growth*float64(ring)))), r*6.2831853/float64(segments))
		waves, amplitude = 0, o.waves.height
		o.waves.lift(&world, depth, spacing)
	}
	for i := range waves {
		w0, w1 := o.p[9+2*i], o.p[10+2*i]
		dx, dz, k := float64(w0[0]), float64(w0[1]), float64(w0[2])
		shoal := smoothstep64(0, 1.2, float64(depth*k))
		a, q := float64(float64(w1[0])*shoal), float64(float64(w1[1])*shoal)
		s, c := det.Sincos(float64(k*(float64(dx*x)+float64(dz*z))) - float64(float64(w0[3])*time) + float64(w1[2]))
		ka, kq := float64(k*a), float64(k*q)
		world[0] += float64(q * dx * c)
		world[1] += float64(a * s)
		world[2] += float64(q * dz * c)
		along[0] -= float64(kq * dx * dx * s)
		along[1] += float64(ka * dx * c)
		along[2] -= float64(kq * dx * dz * s)
		across[0] -= float64(kq * dx * dz * s)
		across[1] += float64(ka * dz * c)
		across[2] -= float64(kq * dz * dz * s)
		amplitude += a
	}
	phase := fraction(float64(time*float64(o.p[0][3])/9) + float64(0.15*det.Sin(float64(x*0.07)+1.3)) + float64(0.08*det.Sin(float64(x*0.19))))
	surge := float64(smoothstep64(0, 0.28, phase) * (1 - smoothstep64(0.28, 1, phase)))
	world[1] += float64(float64(o.p[4][3]) * 0.45 * surge * (1 - smoothstep64(0.3, 4, depth)))
	crest := 0.5
	if amplitude > 0 {
		crest = math.Max(0, math.Min(1, float64((world[1]-level)/float64(amplitude*1.2)*0.5)+0.5))
	}
	normal := unit64(cross64(across, along))
	out := clipVertex{
		color: [4]float32{float32(float64(along[0]*across[2]) - float64(along[2]*across[0])), float32(crest), float32(depth)},
		world: [3]float32{float32(world[0]), float32(world[1]), float32(world[2])},
		uv:    [2]float32{float32(x), float32(z)},
	}
	for i := range normal {
		out.normal[i] = float32(normal[i])
	}
	out.clip = transformToClip(o.viewProj, out.world)
	out.clip[2] = min(out.clip[2], float32(out.clip[3]*0.99999))
	return out
}

func unit64(v [3]float64) [3]float64 {
	length := math.Sqrt(dot64(v, v))
	return [3]float64{v[0] / length, v[1] / length, v[2] / length}
}

// seaPoint is what the shader interpolates for one pixel.
type seaPoint struct {
	world, normal          [3]float64
	jacobian, crest, still float64    // still is the depth of the water at rest
	rest                   [2]float64 // where the water would be without waves
}

func (o *ocean) fill(target rasterTarget, v *[3]rasterVertex) {
	a, b, c := [2]float32{v[0].x, v[0].y}, [2]float32{v[1].x, v[1].y}, [2]float32{v[2].x, v[2].y}
	area := edge(a, b, c)
	if math.Abs(float64(area)) < 1e-6 {
		return
	}
	// at also serves the pixels next to the triangle, for the slopes of the picture.
	at := func(x, y int) seaPoint {
		p := [2]float32{float32(x) + 0.5, float32(y) + 0.5}
		w := [3]float64{float64(edge(b, c, p) / area), float64(edge(c, a, p) / area), float64(edge(a, b, p) / area)}
		sum := 0.0
		for i := range w {
			w[i] = float64(w[i] * float64(v[i].invW))
			sum += w[i]
		}
		var out seaPoint
		for i := range w {
			share := w[i] / sum
			for j := range 3 {
				out.world[j] += float64(share * float64(v[i].world[j]))
				out.normal[j] += float64(share * float64(v[i].normal[j]))
			}
			out.jacobian += float64(share * float64(v[i].color[0]))
			out.crest += float64(share * float64(v[i].color[1]))
			out.still += float64(share * float64(v[i].color[2]))
			out.rest[0] += float64(share * float64(v[i].uv[0]))
			out.rest[1] += float64(share * float64(v[i].uv[1]))
		}
		return out
	}
	x0, y0, x1, y1 := triangleBox(target, v)
	for y := target.firstRowFrom(y0); y <= y1; y += max(target.rowStep, 1) {
		for x := x0; x <= x1; x++ {
			p := [2]float32{float32(x) + 0.5, float32(y) + 0.5}
			if !covers(b, c, p, area) || !covers(c, a, p, area) || !covers(a, b, p, area) {
				continue
			}
			depth := (float32(v[0].depth*edge(b, c, p)) + float32(v[1].depth*edge(c, a, p)) + float32(v[2].depth*edge(a, b, p))) / area
			if !depthPasses(target, x, y, depth) {
				continue
			}
			side, below := at(x^1, y), at(x, y^1)
			color, ok := o.shade(at(x, y), side, below)
			if !ok {
				continue
			}
			writeRasterColor(target, x, y, color)
			if target.id != nil {
				writeTextureUint32(target.id, target.idLayer, x, y, 0)
			}
			writeDepth(target.depth, target.depthLayer, x, y, ndcToDepth(depth))
		}
	}
}

// shade is fragmentMain of the shader. side and below are the other pixels of the
// block of four, where the GPU takes its derivatives. The color is multiplied by the
// alpha. A pixel over dry land is not drawn.
func (o *ocean) shade(at, side, below seaPoint) (out [4]float32, wet bool) {
	depth := math.Max(at.world[1]-o.floor(at.world[0], at.world[2]), 0)
	cover := 1.0
	if o.p[6][2] > 0.5 {
		if cover = smoothstep64(0, 0.04, depth); cover <= 0 {
			return out, false
		}
	}
	shore := o.shore(at.world[0], at.world[2])
	eye := vec64(o.p[7])
	time := float64(float64(o.p[0][2]) * float64(o.p[0][3]))
	view, dist := toward64(at.world, eye)
	var normal, normalSide, normalBelow [3]float64
	var slopes [5]float64
	pixel := stepsTo(at, side, below)
	if o.waves != nil {
		_, distSide := toward64(side.world, eye)
		_, distBelow := toward64(below.world, eye)
		slopes = o.waves.slopes(at, dist, pixel)
		normal, normalSide, normalBelow = waveNormal(slopes),
			waveNormal(o.waves.slopes(side, distSide, pixel)), waveNormal(o.waves.slopes(below, distBelow, pixel))
	} else {
		normal, normalSide, normalBelow = o.rippledNormals(at, side, below, time)
	}
	turn := 0.0
	for i := range normal {
		width := math.Abs(normalSide[i]-normal[i]) + math.Abs(normalBelow[i]-normal[i])
		turn += float64(width * width)
	}
	base := float64(o.p[2][3])
	rough := math.Max(base, math.Min(0.5, base+float64(0.6*math.Sqrt(turn))+float64(dist*0.0003)))
	nv := math.Max(dot64(normal, view), 1e-3)
	light := unit64(vec64(o.p[34]))
	sun, ambient := vec64(o.p[33]), vec64(o.p[32])
	fresnel := 0.02 + float64(0.98*fifth(1-nv))

	mirror := func(normal, world [3]float64) [3]float32 {
		view, _ := toward64(world, eye)
		d := float64(2 * dot64(normal, view))
		return normalize3([3]float32{float32(float64(d*normal[0]) - view[0]), float32(math.Abs(float64(d*normal[1]) - view[1])), float32(float64(d*normal[2]) - view[2])})
	}
	ray := mirror(normal, at.world)
	reflected := o.skyLight(ray, mirror(normalSide, side.world), mirror(normalBelow, below.world))
	if o.mirror != nil {
		reflected = o.mirror.look(at.world, [3]float64{float64(ray[0]), float64(ray[1]), float64(ray[2])}, normal, rough, reflected)
	}

	half := unit64([3]float64{light[0] + view[0], light[1] + view[1], light[2] + view[2]})
	nl, nh := math.Max(dot64(normal, light), 0), math.Max(dot64(normal, half), 0)
	al := float64(rough * rough)
	k := float64(al * 0.5)
	g := float64(nl / (float64(nl*(1-k)) + k) * (nv / (float64(nv*(1-k)) + k)))
	fh := 0.02 + float64(0.98*fifth(1-math.Max(dot64(half, view), 0)))
	lobe := func(al float64) float64 {
		al2 := float64(al * al)
		d := float64(nh*nh*(al2-1)) + 1
		return float64(al2 / float64(3.14159265*d*d) * g * fh / math.Max(float64(4*nv), 1e-3))
	}
	narrow := math.Max(float64(rough*0.42), 0.02)
	wide, tight := lobe(al), float64(lobe(float64(narrow*narrow))*0.35)
	sunPath := 0.0
	if o.mirror != nil {
		sunPath = o.sunPath(normal, half, light, view, rough)
	}
	limit := 64.0
	if o.p[33][3] > 0 {
		limit = float64(o.p[33][3])
	}

	back := math.Max(0, math.Min(1, float64(-dot64(view, light)*0.5)+0.5))
	through := float64(0.18*back*back*back*back) + float64(0.12*math.Max(-dot64(normal, light), 0))
	crest := float64(at.crest * at.crest)
	foamShade, foamSun, foamGlow := 0.55, 0.04, 0.0
	var whitecaps func(lace, patches float64) float64
	if o.waves != nil {
		foamShade, foamSun, foamGlow = 1.4, 0.2, 0.05
		whitecaps = func(lace, patches float64) float64 {
			return o.waves.whitecaps(at, eye, slopes, pixel, lace, patches)
		}
	}
	foam := o.foam(at, dist, time, depth, shore, whitecaps)
	clarity := float64(o.p[1][3])
	if o.p[23][0] > 0 {
		clear := smoothstep64(0, float64(float64(o.p[23][1])*3), shore)
		clarity = float64(clarity * (float64(float64(o.p[23][2])*(1-clear)) + clear))
	}
	seen := det.Exp(float64(-3 * depth * 0.5 * (1 + 1/math.Max(view[1], 0.08)) / clarity))
	deep := math.Max(0, math.Min(1, 1-det.Exp(-depth/float64(clarity*0.6))))
	alpha := 1 - float64(seen*(1-fresnel))
	alpha = float64(alpha*(1-foam)) + foam
	level := unit64([3]float64{-view[0], 0.001, -view[2]})
	flat := func(world [3]float64) [3]float32 {
		view, _ := toward64(world, eye)
		return normalize3([3]float32{float32(-view[0]), 0.001, float32(-view[2])})
	}
	extent := float64(o.p[0][1])
	fog := math.Max(1-det.Exp(-dist/float64(extent*0.25)), smoothstep64(0.7, 0.98, dist/extent))
	horizon := o.skyLight([3]float32{float32(level[0]), float32(level[1]), float32(level[2])}, flat(side.world), flat(below.world))

	alpha = float64((float64(alpha*(1-fog)) + fog) * cover)
	for i := range 3 {
		glint := math.Min(math.Min(float64(sun[i]*wide), limit)+float64(sun[i]*tight), limit)
		if o.mirror != nil {
			glint = float64(glint*0.65) + float64(math.Min(float64(sun[i]*sunPath), 32)*0.35)
		}
		scatter := float64(float64(o.p[3][i]) * (float64(sun[i]*through) + float64(ambient[i]*0.12)) * crest)
		tint := det.Exp(float64(-math.Min(depth, float64(clarity*2.5)) * [3]float64{0.44, 0.15, 0.06}[i] * 0.5 / math.Max(clarity, 0.01)))
		shallow := float64(float64(o.p[2][i]) * tint * ambient[i])
		water := float64(shallow*(1-deep)) + float64((float64(float64(o.p[1][i])*ambient[i])+scatter)*deep)
		lace := float64(float64(o.p[4][i]) * (float64(ambient[i]*foamShade) + float64(sun[i]*foamSun*nl) + foamGlow))
		color := float64(water*(1-seen)*(1-fresnel)) + float64(reflected[i]*fresnel) + glint
		color = float64(color*(1-foam)) + float64(lace*foam)
		color = float64((float64(color*(1-fog)) + float64(horizon[i]*fog)) * cover)
		if o.p[7][3] == 0 {
			color = float64(float64(encodeSRGBChannel(max(float32(color/math.Max(alpha, 1e-4)), 0))) * alpha)
		}
		out[i] = float32(min(color, maxLight))
	}
	out[3] = float32(alpha)
	return out, true
}

func vec64(v [4]float32) [3]float64 {
	return [3]float64{float64(v[0]), float64(v[1]), float64(v[2])}
}

func toward64(from, to [3]float64) ([3]float64, float64) {
	d := [3]float64{to[0] - from[0], to[1] - from[1], to[2] - from[2]}
	length := math.Sqrt(dot64(d, d))
	return [3]float64{d[0] / length, d[1] / length, d[2] / length}, length
}

func fraction(v float64) float64 { return v - math.Floor(v) }

func fifth(v float64) float64 {
	square := float64(v * v)
	return float64(square * square * v)
}

// ripple and rippled are the function od of the shader.
func (o *ocean) ripple(world [3]float64, time float64) [2]float64 {
	wind := [2]float64{float64(o.p[9][0]), float64(o.p[9][1])}
	noise := cloudNoise([2]float64{float64(world[0]*0.22) - float64(wind[0]*time*0.12), float64(world[2]*0.22) - float64(wind[1]*time*0.12)}) - 0.5
	return [2]float64{world[0] + float64(1.5*noise), world[2] - float64(1.1*noise)}
}

// rippledNormals are the normals of a pixel and of the ones beside and below.
func (o *ocean) rippledNormals(at, side, below seaPoint, time float64) (normal, normalSide, normalBelow [3]float64) {
	ripple, rippleSide, rippleBelow := o.ripple(at.world, time), o.ripple(side.world, time), o.ripple(below.world, time)
	pixel := [2]float64{
		math.Abs(rippleSide[0]-ripple[0]) + math.Abs(rippleBelow[0]-ripple[0]),
		math.Abs(rippleSide[1]-ripple[1]) + math.Abs(rippleBelow[1]-ripple[1]),
	}
	return o.rippled(at, ripple, pixel, time), o.rippled(side, rippleSide, pixel, time), o.rippled(below, rippleBelow, pixel, time)
}

func (o *ocean) rippled(at seaPoint, ripple, pixel [2]float64, time float64) [3]float64 {
	normal := unit64(at.normal)
	dx, dz := at.world[0]-float64(o.p[7][0]), at.world[2]-float64(o.p[7][2])
	detail := 1 - smoothstep64(40, 500, math.Sqrt(float64(dx*dx)+float64(dz*dz)))
	if detail <= 0 {
		return normal
	}
	var slope [2]float64
	lambda, height := 1.7, 0.035
	for i := range 6 {
		sin, cos := det.Sincos(float64(float64(i) * 2.39996))
		x, z := float64(float64(o.p[9][0])*0.65)+cos, float64(float64(o.p[9][1])*0.65)+sin
		length := math.Sqrt(float64(x*x) + float64(z*z))
		x, z = x/length, z/length
		k := 6.2831853 / lambda
		phase := float64(k*(float64(x*ripple[0])+float64(z*ripple[1]))) - float64(math.Sqrt(float64(9.81*k))*time) + float64(float64(i)*1.7)
		fade := 1 - smoothstep64(0.6, 2, float64(k*(float64(math.Abs(x)*pixel[0])+float64(math.Abs(z)*pixel[1]))))
		g := float64(height * det.Cos(phase) * fade)
		slope[0] += float64(x * g)
		slope[1] += float64(z * g)
		lambda, height = float64(lambda*0.74), float64(height*0.83)
	}
	return unit64([3]float64{normal[0] - float64(slope[0]*detail), normal[1], normal[2] - float64(slope[1]*detail)})
}

// foam takes the foam of the waves of a spectrum from whitecaps, and it shows farther then.
func (o *ocean) foam(at seaPoint, dist, time, depth, shore float64, whitecaps func(lace, patches float64) float64) float64 {
	near, far := 80.0, 250.0
	if whitecaps != nil {
		near, far = 1500, 6000
	}
	if dist >= far {
		return 0
	}
	x, z := at.world[0]+float64(time*0.07), at.world[2]+float64(time*0.035)
	cells := seaNoise([2]float64{float64(x * 0.65), float64(z * 1.1)})
	lace := smoothstep64(0.94, 0.995, 1-math.Abs(float64(2*cells)-1))
	patches := smoothstep64(0.32, 0.67, seaNoise([2]float64{float64(x*0.19) + 3.1, float64(z*0.19) + 3.1}))
	var foam float64
	if whitecaps != nil {
		foam = whitecaps(lace, patches)
	} else {
		foam = float64((1 - smoothstep64(0.12, 0.35, at.jacobian)) * lace * patches)
	}
	if o.p[6][2] > 0.5 {
		// Breakers roll in and wash up the beach every nine seconds.
		phase := fraction(time/9 + float64(0.15*det.Sin(float64(at.world[0]*0.07)+1.3)) + float64(0.08*det.Sin(float64(at.world[0]*0.19))))
		where := 1.6 - float64(1.35*smoothstep64(0, 0.28, phase))
		off := (at.still - where) / 0.16
		breaker := float64(det.Exp(-float64(off*off)) * (1 - smoothstep64(0.28, 0.6, phase)))
		edge := float64((1 - smoothstep64(0, 0.1, depth)) * smoothstep64(0.002, 0.03, depth))
		wash := float64((1 - smoothstep64(0.2, 1.2, at.still)) * (1 - smoothstep64(0.25, 0.95, phase)) * 0.18)
		foam = math.Max(foam, float64((float64(breaker*(0.3+float64(0.7*lace)))+float64(edge*lace)+float64(wash*lace))*patches*1.6))
		if o.p[23][0] > 0 {
			band := float64((1 - smoothstep64(0, float64(o.p[23][1]), shore)) * smoothstep64(-0.5, 0.25, shore))
			foam = math.Max(foam, float64(band*(0.45+float64(0.55*lace))*patches*1.4))
		}
	}
	foam = float64(foam * float64(o.p[3][3]))
	return float64(math.Min(foam, 1) * (1 - smoothstep64(near, far, dist)))
}

// seaNoise is the function ob of the shader.
func seaNoise(p [2]float64) (v float64) {
	weight := 0.5
	for range 4 {
		v += float64(weight * cloudNoise(p))
		p = [2]float64{float64(p[0]*2.03) + 17.1, float64(p[1]*2.03) + 17.1}
		weight /= 2
	}
	return v
}

// skyLight is oceanSky of the shader. The rays of the two pixels beside set how much
// detail the clouds show.
func (o *ocean) skyLight(ray, side, below [3]float32) [3]float64 {
	d := [3]float64{float64(ray[0]), float64(ray[1]), float64(ray[2])}
	intensity := float64(o.p[24][3])
	var out [3]float64
	if o.p[26][3] != 4 {
		pole := o.p[26]
		if ray[1] >= 0 {
			pole = o.p[24]
		}
		up := math.Abs(d[1])
		for i := range out {
			out[i] = float64((float64(float64(o.p[25][i])*(1-up)) + float64(float64(pole[i])*up)) * intensity)
		}
		return out
	}
	for i, v := range o.sky.Radiance(d) {
		out[i] = float64(v * intensity)
	}
	if o.clouds.coverage > 0 {
		light, alpha := o.clouds.surface(ray, side, below)
		for i := range out {
			out[i] = float64(out[i]*(1-alpha)) + light[i]
		}
	}
	return out
}
