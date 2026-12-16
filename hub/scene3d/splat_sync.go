package scene3d

import (
	"encoding/json"
	"errors"
	"sort"

	"m31labs.dev/gosx/crdt"
	"m31labs.dev/gosx/scene"
)

// ApplySplatDiff incrementally applies canonical splat nodes to the replicated
// command document. Non-splat canonical fields retain DiffIR's existing path.
func (d *Doc) ApplySplatDiff(previous, next scene.IR, message string) ([]scene.Command, crdt.ChangeHash, error) {
	commands := scene.DiffIRCommands(previous, next)
	// Filter splat commands already produced by DiffIRCommands; the dedicated
	// snapshots are authoritative for this method's incremental stream.
	filtered := commands[:0]
	for _, command := range commands {
		if command.ObjectID == "" || command.Kind != scene.CommandCreateObject && command.Kind != scene.CommandPatchSplat {
			filtered = append(filtered, command)
		}
	}
	commands = filtered

	// represent payload edits as an atomic replacement pair for older readers.
	old := map[string]scene.IRNode{}
	fresh := map[string]scene.IRNode{}
	for _, node := range previous.Nodes {
		if node.Kind == "splat" && node.Splat != nil {
			old[node.ID] = node
		}
	}
	for _, node := range next.Nodes {
		if node.Kind == "splat" && node.Splat != nil {
			fresh[node.ID] = node
		}
	}
	ids, seen := []string{}, map[string]bool{}
	for id := range old {
		ids = append(ids, id)
		seen[id] = true
	}
	for id := range fresh {
		if !seen[id] {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	for _, id := range ids {
		before, had := old[id]
		after, has := fresh[id]
		switch {
		case !had && has:
			commands = append(commands, scene.CreateCanonicalSplatCommand(after))
		case had && !has:
			commands = append(commands, scene.Command{Kind: scene.CommandRemoveObject, ObjectID: id})
		case had && has:
			if !sameJSON(before.Splat, after.Splat) {
				commands = append(commands, scene.Command{Kind: scene.CommandRemoveObject, ObjectID: id}, scene.CreateCanonicalSplatCommand(after))
			}
			if !sameJSON(before.Transform, after.Transform) {
				t := after.Transform
				commands = append(commands, scene.SetTransformCommand(id, scene.TransformPatch{X: t.X, Y: t.Y, Z: t.Z, RotationX: t.RotationX, RotationY: t.RotationY, RotationZ: t.RotationZ, ScaleX: t.ScaleX, ScaleY: t.ScaleY, ScaleZ: t.ScaleZ}))
			}
		}
	}
	hash, err := d.Apply(commands, message)
	return commands, hash, err
}

func sameJSON(a, b any) bool {
	left, _ := json.Marshal(a)
	right, _ := json.Marshal(b)
	return string(left) == string(right)
}

// ExtractSplatSnapshots materializes the currently replicated splat payloads.
func (d *Doc) ExtractSplatSnapshots() ([]scene.IRSplatNode, error) {
	commands, err := d.Commands()
	if err != nil {
		return nil, err
	}
	byID := map[string]scene.IRSplatNode{}
	for _, command := range commands {
		if command.Kind == scene.CommandRemoveObject {
			delete(byID, command.ObjectID)
			continue
		}
		if command.Kind != scene.CommandCreateObject {
			continue
		}
		raw, err := json.Marshal(command.Data)
		if err != nil {
			return nil, err
		}
		var payload struct {
			Kind  string `json:"kind"`
			Props struct {
				Splat *scene.IRSplatNode `json:"splat"`
			} `json:"props"`
		}
		if json.Unmarshal(raw, &payload) != nil || payload.Kind != "splat" || payload.Props.Splat == nil {
			continue
		}
		byID[command.ObjectID] = *payload.Props.Splat
	}
	ids := make([]string, 0, len(byID))
	for id := range byID {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := make([]scene.IRSplatNode, 0, len(ids))
	for _, id := range ids {
		out = append(out, byID[id])
	}
	return out, nil
}

// SplatImpulseEvent is a sequenced user interaction event.
type SplatImpulseEvent struct {
	ObjectID string     `json:"objectId"`
	Tick     uint64     `json:"tick"`
	EventID  string     `json:"eventId"`
	HitPoint [3]float64 `json:"hitPoint"`
	Impulse  [3]float64 `json:"impulse"`
	Radius   float64    `json:"radius"`
}

// SplatCageKeyframe stores one quantized solver cage frame.
type SplatCageKeyframe struct {
	ObjectID     string    `json:"objectId"`
	Tick         uint64    `json:"tick"`
	TopologyHash string    `json:"topologyHash"`
	Positions    []float32 `json:"positions"`
}

func EncodeSplatImpulse(e SplatImpulseEvent) ([]byte, error) {
	if e.ObjectID == "" || e.EventID == "" {
		return nil, errors.New("splat event needs objectId and eventId")
	}
	return json.Marshal(e)
}
func DecodeSplatImpulse(b []byte) (SplatImpulseEvent, error) {
	var e SplatImpulseEvent
	err := json.Unmarshal(b, &e)
	if err == nil && (e.ObjectID == "" || e.EventID == "") {
		err = errors.New("splat event needs objectId and eventId")
	}
	return e, err
}
func EncodeSplatCageKeyframe(k SplatCageKeyframe) ([]byte, error) {
	if k.ObjectID == "" || k.TopologyHash == "" {
		return nil, errors.New("splat keyframe needs objectId and topologyHash")
	}
	return json.Marshal(k)
}
func DecodeSplatCageKeyframe(b []byte) (SplatCageKeyframe, error) {
	var k SplatCageKeyframe
	err := json.Unmarshal(b, &k)
	if err == nil && (k.ObjectID == "" || k.TopologyHash == "") {
		err = errors.New("splat keyframe needs objectId and topologyHash")
	}
	return k, err
}

// SplatEventQueue deduplicates by EventID and drains in tick/ID order.
type SplatEventQueue struct{ events map[string]SplatImpulseEvent }

func (q *SplatEventQueue) Push(e SplatImpulseEvent) bool {
	if e.EventID == "" {
		return false
	}
	if q.events == nil {
		q.events = map[string]SplatImpulseEvent{}
	}
	if _, ok := q.events[e.EventID]; ok {
		return false
	}
	q.events[e.EventID] = e
	return true
}
func (q *SplatEventQueue) Drain() []SplatImpulseEvent {
	out := make([]SplatImpulseEvent, 0, len(q.events))
	for _, e := range q.events {
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Tick != out[j].Tick {
			return out[i].Tick < out[j].Tick
		}
		return out[i].EventID < out[j].EventID
	})
	q.events = nil
	return out
}

var _ = crdt.ChangeHash{}

// Keep API docs explicit while allowing error assertions by callers.
var _ = errors.Is
var _ = scene.CommandCreateObject
