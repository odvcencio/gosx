package sim

// snapshotEntry holds a single frame's snapshot data.
type snapshotEntry struct {
	frame uint64
	data  []byte
}

// snapshotRing is a fixed-capacity circular buffer of simulation snapshots.
type snapshotRing struct {
	entries []snapshotEntry
	head    int
	size    int
	cap     int
}

// newSnapshotRing creates a ring buffer that holds up to capacity snapshots.
func newSnapshotRing(capacity int) *snapshotRing {
	return &snapshotRing{
		entries: make([]snapshotEntry, capacity),
		cap:     capacity,
	}
}

// Push stores a snapshot for the given frame, copying data to avoid aliasing.
func (r *snapshotRing) Push(frame uint64, data []byte) {
	old := r.entries[r.head].data
	var cp []byte
	if cap(old) >= len(data) {
		cp = old[:len(data)]
	} else {
		cp = make([]byte, len(data))
	}
	copy(cp, data)
	r.entries[r.head] = snapshotEntry{frame: frame, data: cp}
	r.head = (r.head + 1) % r.cap
	if r.size < r.cap {
		r.size++
	}
}

// clear drops every entry.
func (r *snapshotRing) clear() {
	for i := range r.entries {
		r.entries[i] = snapshotEntry{}
	}
	r.head = 0
	r.size = 0
}

// Get retrieves the snapshot for a given frame, scanning from newest to oldest.
// Returns nil, false if the frame is not in the buffer.
func (r *snapshotRing) Get(frame uint64) ([]byte, bool) {
	for i := 0; i < r.size; i++ {
		idx := (r.head - 1 - i + r.cap) % r.cap
		if r.entries[idx].frame == frame {
			data := make([]byte, len(r.entries[idx].data))
			copy(data, r.entries[idx].data)
			return data, true
		}
	}
	return nil, false
}
