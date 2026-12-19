package scene3d

import (
	"encoding/json"
	"errors"
	"reflect"
	"sort"

	"m31labs.dev/gosx/crdt"
	"m31labs.dev/gosx/scene"
)

// ApplySplatDiff incrementally applies canonical splat nodes to the replicated
// command document. Non-splat canonical fields retain DiffIR's existing path.
func (d *Doc) ApplySplatDiff(previous, next scene.IR, message string) ([]scene.Command, crdt.ChangeHash, error) {
	// Build the authoritative splat ID sets before filtering DiffIRCommands.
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

	commands := filterCanonicalSplatCommands(scene.DiffIRCommands(previous, next), old, fresh)

	// represent payload edits as an atomic replacement pair for older readers.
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
			if !sameSplatPayload(before.Splat, after.Splat) {
				commands = append(commands, scene.Command{Kind: scene.CommandRemoveObject, ObjectID: id}, scene.CreateCanonicalSplatCommand(after))
			}
			if !sameTransform(before.Transform, after.Transform) {
				t := after.Transform
				commands = append(commands, scene.SetTransformCommand(id, scene.TransformPatch{X: t.X, Y: t.Y, Z: t.Z, RotationX: t.RotationX, RotationY: t.RotationY, RotationZ: t.RotationZ, ScaleX: t.ScaleX, ScaleY: t.ScaleY, ScaleZ: t.ScaleZ}))
			}
		}
	}
	hash, err := d.Apply(commands, message)
	return commands, hash, err
}

func filterCanonicalSplatCommands(commands []scene.Command, old, fresh map[string]scene.IRNode) []scene.Command {
	// The canonical snapshot path replaces splat creates/patches, but ordinary
	// create commands (meshes, lights, labels, etc.) must remain untouched.
	filtered := commands[:0]
	for _, command := range commands {
		if command.Kind == scene.CommandPatchSplat && command.ObjectID != "" {
			continue
		}
		if command.Kind == scene.CommandCreateObject && command.ObjectID != "" {
			_, wasSplat := old[command.ObjectID]
			_, isSplat := fresh[command.ObjectID]
			if wasSplat || isSplat || createPayloadIsSplat(command.Data) {
				continue
			}
		}
		filtered = append(filtered, command)
	}
	return filtered
}

func sameSplatPayload(a, b *scene.IRSplatNode) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Src == b.Src && a.FallbackPosterURL == b.FallbackPosterURL &&
		a.UpAxis == b.UpAxis && a.Opacity == b.Opacity && a.SHDegree == b.SHDegree &&
		a.Tint == b.Tint && sameFloat3(a.ClipMin, b.ClipMin) && sameFloat3(a.ClipMax, b.ClipMax) &&
		a.PointScale == b.PointScale && sameBool(a.Visible, b.Visible) && reflect.DeepEqual(a.Deformable, b.Deformable)
}

func sameFloat3(a, b *[3]float64) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func sameBool(a, b *bool) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func sameTransform(a, b scene.IRTransform) bool {
	return a.ParentNode == b.ParentNode && a.X == b.X && a.Y == b.Y && a.Z == b.Z &&
		a.RotationX == b.RotationX && a.RotationY == b.RotationY && a.RotationZ == b.RotationZ &&
		a.SpinX == b.SpinX && a.SpinY == b.SpinY && a.SpinZ == b.SpinZ &&
		a.ScaleX == b.ScaleX && a.ScaleY == b.ScaleY && a.ScaleZ == b.ScaleZ &&
		sameFloat64Slice(a.ParentMatrix, b.ParentMatrix)
}

func sameFloat64Slice(a, b []float64) bool {
	if len(a) != len(b) || (a == nil) != (b == nil) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func createPayloadIsSplat(data any) bool {
	switch payload := data.(type) {
	case scene.CommandPayload:
		return payload.Kind == "splat"
	case *scene.CommandPayload:
		return payload != nil && payload.Kind == "splat"
	case map[string]any:
		return payloadString(payload["kind"]) == "splat"
	case json.RawMessage:
		var decoded struct {
			Kind string `json:"kind"`
		}
		return json.Unmarshal(payload, &decoded) == nil && decoded.Kind == "splat"
	default:
		return false
	}
}

func payloadString(value any) string {
	text, _ := value.(string)
	return text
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
		if splat, ok := extractSplatPayload(command.Data); ok {
			byID[command.ObjectID] = splat
		}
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

func extractSplatPayload(data any) (scene.IRSplatNode, bool) {
	var kind string
	var props any
	switch payload := data.(type) {
	case scene.CommandPayload:
		kind, props = payload.Kind, payload.Props
	case *scene.CommandPayload:
		if payload == nil {
			return scene.IRSplatNode{}, false
		}
		kind, props = payload.Kind, payload.Props
	case map[string]any:
		kind, _ = payload["kind"].(string)
		props = payload["props"]
	case json.RawMessage:
		var decoded struct {
			Kind  string                     `json:"kind"`
			Props map[string]json.RawMessage `json:"props"`
		}
		if json.Unmarshal(payload, &decoded) != nil || decoded.Kind != "splat" {
			return scene.IRSplatNode{}, false
		}
		var splat scene.IRSplatNode
		if json.Unmarshal(decoded.Props["splat"], &splat) != nil {
			return scene.IRSplatNode{}, false
		}
		return splat, true
	default:
		return scene.IRSplatNode{}, false
	}
	if kind != "splat" {
		return scene.IRSplatNode{}, false
	}
	switch values := props.(type) {
	case map[string]any:
		if splat, ok := values["splat"].(scene.IRSplatNode); ok {
			return splat, true
		}
		if splat, ok := values["splat"].(*scene.IRSplatNode); ok && splat != nil {
			return *splat, true
		}
	case struct {
		Splat *scene.IRSplatNode `json:"splat"`
	}:
		if values.Splat != nil {
			return *values.Splat, true
		}
	}
	return scene.IRSplatNode{}, false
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
