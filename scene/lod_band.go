package scene

// LODBandIR is the camera-distance band of a record that a LODGroup level
// emitted. The browser draws the record only while the distance from the camera
// to LODCenter, the group's position, lies in [LODMinDistance, LODMaxDistance).
// The nearest level also covers everything nearer, and a zero maximum has no far
// limit. A record with no LODGroup always draws.
type LODBandIR struct {
	LODGroup       string      `json:"lodGroup,omitempty"`
	LODLevel       int         `json:"lodLevel,omitempty"`
	LODMinDistance float64     `json:"lodMinDistance,omitempty"`
	LODMaxDistance float64     `json:"lodMaxDistance,omitempty"`
	LODCenter      *[3]float64 `json:"lodCenter,omitempty"`
}

func (band LODBandIR) setOn(record map[string]any) {
	if band.LODGroup == "" {
		return
	}
	setString(record, "lodGroup", band.LODGroup)
	setInt(record, "lodLevel", band.LODLevel)
	setNumeric(record, "lodMinDistance", band.LODMinDistance)
	setNumeric(record, "lodMaxDistance", band.LODMaxDistance)
	if band.LODCenter != nil {
		record["lodCenter"] = append([]float64(nil), band.LODCenter[:]...)
	}
}

// lodStarts is the length of every record list before a level is lowered.
type lodStarts struct {
	objects, models, points, instanced, instancedGLB, compute, lights, labels, sprites, html int
}

func (l *graphLowerer) lodStarts() lodStarts {
	return lodStarts{
		len(l.objects), len(l.models), len(l.points), len(l.instancedMeshes), len(l.instancedGLBMeshes),
		len(l.computeParticles), len(l.lights), len(l.pending), len(l.pendingSprites), len(l.pendingHTML),
	}
}

func (l *graphLowerer) annotateLODRecords(start lodStarts, band LODBandIR) {
	for i := start.objects; i < len(l.objects); i++ {
		record := &l.objects[i]
		record.LODGroup, record.LODLevel = band.LODGroup, band.LODLevel
		record.LODMinDistance, record.LODMaxDistance = band.LODMinDistance, band.LODMaxDistance
	}
	for i := start.models; i < len(l.models); i++ {
		record := &l.models[i]
		record.LODGroup, record.LODLevel = band.LODGroup, band.LODLevel
		record.LODMinDistance, record.LODMaxDistance = band.LODMinDistance, band.LODMaxDistance
	}
	if band.LODLevel == 0 {
		band.LODMinDistance = 0
	}
	for i := start.instanced; i < len(l.instancedMeshes); i++ {
		record := &l.instancedMeshes[i]
		record.LODGroup, record.LODLevel = band.LODGroup, band.LODLevel
		record.LODMinDistance, record.LODMaxDistance = band.LODMinDistance, band.LODMaxDistance
		record.X, record.Y, record.Z = band.LODCenter[0], band.LODCenter[1], band.LODCenter[2]
	}
	for i := start.points; i < len(l.points); i++ {
		l.points[i].LODBandIR = band
	}
	for i := start.instancedGLB; i < len(l.instancedGLBMeshes); i++ {
		l.instancedGLBMeshes[i].LODBandIR = band
	}
	for i := start.compute; i < len(l.computeParticles); i++ {
		l.computeParticles[i].LODBandIR = band
	}
	for i := start.lights; i < len(l.lights); i++ {
		l.lights[i].LODBandIR = band
	}
	// Labels, sprites and HTML become records after every anchor is known.
	for i := start.labels; i < len(l.pending); i++ {
		l.pending[i].band = band
	}
	for i := start.sprites; i < len(l.pendingSprites); i++ {
		l.pendingSprites[i].band = band
	}
	for i := start.html; i < len(l.pendingHTML); i++ {
		l.pendingHTML[i].band = band
	}
}
