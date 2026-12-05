package tile2d

// ZoneEvent says what happened between a body and a zone this step.
type ZoneEvent uint8

const (
	// ZoneEnter is reported on the step a body first overlaps a zone.
	ZoneEnter ZoneEvent = iota + 1
	// ZoneStay is reported on every later step the body still overlaps it.
	ZoneStay
	// ZoneExit is reported on the step the body stops overlapping it (or the zone is disabled).
	ZoneExit
)

// Zone is a box that reports overlap with a body. What it means (pickup,
// checkpoint, door, water) is the game's business: use ID and Data.
type Zone struct {
	// ID identifies the zone to the caller; Zones does not require it to be unique.
	ID int
	// Box is the area in world units.
	Box Box
	// Pad grows Box by this many units on every side when testing, for a forgiving
	// pickup (2 to 4 units feels fair at 8-unit tiles).
	Pad int
	// Once makes the zone report ZoneEnter a single time, then stay silent until
	// Zones.Reset. It never reports Stay or Exit.
	Once bool
	// Disabled zones report nothing; a body inside one gets ZoneExit.
	Disabled bool
	// Taken is set when a Once zone has fired.
	Taken bool
	// Data is free for the owner.
	Data any
}

// Zones is an ordered set of zones. Events come out in the order zones were added.
type Zones struct {
	list []*Zone
}

// Add appends a zone and returns it, so the caller can move or disable it later.
func (zs *Zones) Add(z Zone) *Zone {
	p := new(Zone)
	*p = z
	p.Taken = false
	zs.list = append(zs.list, p)
	return p
}

// List returns the zones in order. Do not modify the slice.
func (zs *Zones) List() []*Zone { return zs.list }

// Len returns the number of zones.
func (zs *Zones) Len() int { return len(zs.list) }

// Reset clears every Taken flag (a level restart).
func (zs *Zones) Reset() {
	for _, z := range zs.list {
		z.Taken = false
	}
}

// Toucher remembers which zones one body is inside. Use one per body that is
// tested against the same Zones. The zero value is ready.
type Toucher struct {
	inside []uint64
}

// Clear forgets everything: the next overlap reports ZoneEnter again.
func (t *Toucher) Clear() {
	for i := range t.inside {
		t.inside[i] = 0
	}
}

// Inside reports whether the body was inside zone number i (its position in
// Zones.List) at the last Update.
func (t *Toucher) Inside(i int) bool {
	w := i >> 6
	return i >= 0 && w < len(t.inside) && t.inside[w]>>(uint(i)&63)&1 != 0
}

func (t *Toucher) set(i int, v bool) {
	w := i >> 6
	for w >= len(t.inside) {
		t.inside = append(t.inside, 0)
	}
	if v {
		t.inside[w] |= 1 << (uint(i) & 63)
	} else {
		t.inside[w] &^= 1 << (uint(i) & 63)
	}
}

// Update tests body against every zone and calls fn for each event, in zone
// order. It allocates only when the Toucher first grows for more zones, so pass
// a function value made once rather than a closure per step.
func (zs *Zones) Update(t *Toucher, body Box, fn func(ev ZoneEvent, z *Zone)) {
	for i, z := range zs.list {
		if z.Once {
			if z.Taken || z.Disabled || !body.OverlapsPad(z.Box, z.Pad) {
				continue
			}
			z.Taken = true
			if fn != nil {
				fn(ZoneEnter, z)
			}
			continue
		}
		hit := !z.Disabled && body.OverlapsPad(z.Box, z.Pad)
		was := t.Inside(i)
		switch {
		case hit && !was:
			t.set(i, true)
			if fn != nil {
				fn(ZoneEnter, z)
			}
		case hit && was:
			if fn != nil {
				fn(ZoneStay, z)
			}
		case !hit && was:
			t.set(i, false)
			if fn != nil {
				fn(ZoneExit, z)
			}
		}
	}
}
