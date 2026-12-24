package field

import (
	"testing"

	"m31labs.dev/gosx/hub"
)

var _ Broadcaster = (*hub.Hub)(nil)

type recordingBroadcaster struct {
	events []string
	frames int
}

func (r *recordingBroadcaster) Broadcast(event string, _ any) { r.events = append(r.events, event) }
func (r *recordingBroadcaster) BroadcastBinary([]byte) int    { r.frames++; return 1 }

func streamTestField() *Field {
	return FromFunc([3]int{2, 2, 2}, 1, AABB{Max: [3]float32{1, 1, 1}},
		func(x, y, z float32) []float32 { return []float32{x} })
}

func TestPublishFieldAcceptsAnyBroadcaster(t *testing.T) {
	r := &recordingBroadcaster{}
	if err := PublishField(r, "wind", streamTestField(), QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	if _, err := PublishFieldBinary(r, "wind", streamTestField(), QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	if len(r.events) != 1 || r.events[0] != "field:wind" || r.frames != 1 {
		t.Fatalf("events = %q, binary frames = %d; want one field:wind event and one frame", r.events, r.frames)
	}
}

// A nil *hub.Hub was a valid argument when the functions took that type: it
// reaches the local subscribers and is the same topic owner as a plain nil.
func TestNilHubPublishesToLocalSubscribers(t *testing.T) {
	var none *hub.Hub
	const topic = "nil-hub"
	ch := SubscribeField(nil, topic)
	typed := SubscribeField(none, topic)
	if err := PublishField(none, topic, streamTestField(), QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	if _, err := PublishFieldBinary(none, topic, streamTestField(), QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	if len(ch) != 2 || len(typed) != 2 {
		t.Fatalf("subscribers received %d and %d fields, want 2 each", len(ch), len(typed))
	}
	UnsubscribeField(none, topic, ch)
	UnsubscribeField(nil, topic, typed)
	if err := PublishField(nil, topic, streamTestField(), QuantizeOptions{BitWidth: 8}); err != nil {
		t.Fatal(err)
	}
	if len(ch) != 2 || len(typed) != 2 {
		t.Fatal("a cancelled subscriber still received a field")
	}
}

type sliceBroadcaster []int

func (sliceBroadcaster) Broadcast(string, any)      {}
func (sliceBroadcaster) BroadcastBinary([]byte) int { return 0 }

// A Broadcaster has to be comparable. A value that is not panics, and a server
// that recovers from it must keep the streams of its other hubs.
func TestPanicOnInvalidBroadcasterKeepsOtherStreams(t *testing.T) {
	func() {
		defer func() {
			if recover() == nil {
				t.Error("a broadcaster that is not comparable did not panic")
			}
		}()
		UnsubscribeField(sliceBroadcaster{}, "invalid", make(chan *Field))
	}()
	if !streams.mu.TryLock() {
		t.Fatal("the panic left the streams locked")
	}
	streams.mu.Unlock()
}
