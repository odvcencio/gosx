package field

import (
	"encoding/json"
	"reflect"
	"sync"

	enc "m31labs.dev/gosx/crdt/encoding"
)

const fieldEventPrefix = "field:"

// Broadcaster sends frames to connected clients. *hub.Hub implements it.
//
// Topics are kept per Broadcaster value, so the value must be comparable; a
// pointer is. A nil Broadcaster, also a nil *hub.Hub, reaches only the local
// subscribers.
type Broadcaster interface {
	Broadcast(event string, data any)
	BroadcastBinary(payload []byte) int
}

// normalize turns a nil pointer inside a Broadcaster into a plain nil, so that
// both name the same topics and neither is called.
func normalize(h Broadcaster) Broadcaster {
	if v := reflect.ValueOf(h); v.Kind() == reflect.Pointer && v.IsNil() {
		return nil
	}
	return h
}

// streamState holds, for each (hub, topic) pair, the most recent published
// field (used as the delta base for the next publish) and the set of local
// subscribers. The hub-keyed map ensures two hubs with the same topic name
// don't share state.
type streamState struct {
	mu     sync.Mutex
	topics map[Broadcaster]map[string]*topicState
}

type topicState struct {
	// mu serializes one publish end to end (baseline selection, encoding,
	// delivery, baseline commit) so concurrent publishers on a topic
	// cannot emit deltas against the same predecessor.
	mu          sync.Mutex
	last        *Field        // privately owned reconstruction of the last publish (delta base)
	subscribers []chan *Field // local in-process subscribers, guarded by mu
	resync      bool          // a subscriber joined since the last publish; next auto publish is a keyframe
}

var streams = &streamState{topics: make(map[Broadcaster]map[string]*topicState)}

// get returns (and lazily creates) the topicState for the given hub and topic.
//
// IMPORTANT: callers must hold s.mu before calling get. This function reads
// and mutates s.topics directly without acquiring the lock itself, so calling
// it from an unlocked context is a data race.
func (s *streamState) get(h Broadcaster, topic string) *topicState {
	if s.topics[h] == nil {
		s.topics[h] = make(map[string]*topicState)
	}
	if s.topics[h][topic] == nil {
		s.topics[h][topic] = &topicState{}
	}
	return s.topics[h][topic]
}

// PublishField broadcasts a quantized field to all subscribers of the topic.
//
// Two delivery paths run in parallel:
//  1. Local in-process subscribers (registered via SubscribeField) receive
//     the decoded *Field directly through their channels.
//  2. Connected WebSocket clients receive the JSON-encoded Quantized payload
//     via hub.Broadcast.
//
// If opts.DeltaAgainst is nil and a previous field exists for this topic,
// PublishField automatically uses the previous field as the delta base.
func PublishField(h Broadcaster, topic string, f *Field, opts QuantizeOptions) error {
	h = normalize(h)
	state := topicStateFor(h, topic)
	state.mu.Lock()
	defer state.mu.Unlock()
	q, err := quantizeAndDispatchLocked(state, f, opts)
	if err != nil {
		return err
	}

	// WebSocket broadcast — JSON-encode and ship to connected clients.
	// encoding/json base64-encodes Packed and Preview, so the frame is about
	// 33% larger than q.WireSize. Use PublishFieldBinary when both ends can
	// speak the compact binary form.
	payload, err := json.Marshal(q)
	if err != nil {
		return err
	}
	if h != nil {
		h.Broadcast(fieldEventPrefix+topic, json.RawMessage(payload))
	}
	return nil
}

// fieldBinaryPrefix marks a binary hub frame as a quantized field payload.
// Hub.SyncDoc allocates prefixes 1 through 255 for CRDT documents, so 0 is free
// for application protocols.
const fieldBinaryPrefix byte = 0x00

// PublishFieldBinary is PublishField over the compact binary wire form. It
// returns the number of bytes in the frame.
//
// The frame is about 25% smaller than the JSON frame that PublishField sends,
// because encoding/json base64-encodes the packed payload. Local subscribers
// and the delta bookkeeping behave exactly as they do for PublishField.
//
// The frame layout is one prefix byte, the topic as a length-prefixed string,
// then the payload of Quantized.MarshalBinary. Decode it with DecodeFieldFrame.
//
// The stock GoSX browser runtime ignores binary hub frames, so a caller must
// supply its own decoder before switching a page to this transport.
func PublishFieldBinary(h Broadcaster, topic string, f *Field, opts QuantizeOptions) (int, error) {
	h = normalize(h)
	state := topicStateFor(h, topic)
	state.mu.Lock()
	defer state.mu.Unlock()
	q, err := quantizeAndDispatchLocked(state, f, opts)
	if err != nil {
		return 0, err
	}
	body, err := q.MarshalBinary()
	if err != nil {
		return 0, err
	}
	frame := make([]byte, 0, 1+10+len(topic)+len(body))
	frame = append(frame, fieldBinaryPrefix)
	frame = enc.AppendULEB128(frame, uint64(len(topic)))
	frame = append(frame, topic...)
	frame = append(frame, body...)
	if h != nil {
		h.BroadcastBinary(frame)
	}
	return len(frame), nil
}

// DecodeFieldFrame reads a frame produced by PublishFieldBinary.
func DecodeFieldFrame(frame []byte) (string, *Quantized, error) {
	const op = "field.DecodeFieldFrame"
	if len(frame) == 0 {
		return "", nil, fieldError(op, "frame is empty")
	}
	if frame[0] != fieldBinaryPrefix {
		return "", nil, fieldError(op, "frame prefix is %d, want %d", frame[0], fieldBinaryPrefix)
	}
	r := &wireReader{buf: frame, pos: 1}
	name, err := r.blob()
	if err != nil {
		return "", nil, fieldError(op, "%v", err)
	}
	topic := string(name)
	q, err := DecodeQuantized(frame[r.pos:])
	if err != nil {
		return topic, nil, err
	}
	return topic, q, nil
}

// topicStateFor returns the topic state for (h, topic), creating it if needed.
func topicStateFor(h Broadcaster, topic string) *topicState {
	h = normalize(h)
	streams.mu.Lock()
	defer streams.mu.Unlock()
	return streams.get(h, topic)
}

// cloneField deep-copies f so the stream baseline never aliases caller data.
func cloneField(f *Field) *Field {
	if f == nil {
		return nil
	}
	cp := *f
	cp.Data = append([]float32(nil), f.Data...)
	return &cp
}

// quantizeAndDispatch runs the shared part of both publish paths under the
// topic lock: it picks the delta base, quantizes, records the new base, and
// hands the decoded field to the local subscribers.
func quantizeAndDispatch(h Broadcaster, topic string, f *Field, opts QuantizeOptions) (*Quantized, error) {
	state := topicStateFor(h, topic)
	state.mu.Lock()
	defer state.mu.Unlock()
	return quantizeAndDispatchLocked(state, f, opts)
}

// quantizeAndDispatchLocked is quantizeAndDispatch with state.mu held. The
// baseline is a privately owned reconstruction of the last published field —
// never the caller's *Field, whose buffer the caller may reuse, and never the
// lossy original, which only the publisher could reproduce. Automatic deltas
// are computed against that reconstruction, so a wire receiver applying the
// same deltas reconstructs exactly what local subscribers receive.
func quantizeAndDispatchLocked(state *topicState, f *Field, opts QuantizeOptions) (*Quantized, error) {
	base := opts.DeltaAgainst
	auto := base == nil
	if auto {
		base = state.last
		if base != nil && f != nil && (state.resync || base.Resolution != f.Resolution || base.Components != f.Components) {
			// A subscriber joined since the last frame (or the shape
			// changed): send a keyframe so late receivers can recover
			// the baseline deltas assume.
			base = nil
		}
	}
	if base != nil {
		opts.DeltaAgainst = base
	} else {
		opts.DeltaAgainst = nil
	}

	q, err := f.QuantizeChecked(opts)
	if err != nil {
		return nil, err
	}

	// Always reconstruct: local subscribers and the next delta base must
	// both observe the lossy wire value, not the publisher's original.
	decoded, err := decodeForSubscriber(q, base)
	if err != nil {
		return nil, err
	}

	// Commit the new baseline only after encoding succeeded.
	state.last = cloneField(decoded)
	if auto && base == nil {
		state.resync = false
	}

	for _, ch := range state.subscribers {
		select {
		case ch <- decoded:
		default:
			// Drop if the subscriber is slow; never block the publisher.
		}
	}
	return q, nil
}

// decodeForSubscriber reconstructs the *Field that PublishField just emitted,
// applying delta against the previous base if necessary. We deliberately
// round-trip through the codec rather than handing out the original *Field,
// because the codec is lossy and subscribers should observe the same data
// the wire format will produce. This guarantees server and client agreement.
func decodeForSubscriber(q *Quantized, base *Field) (*Field, error) {
	if q.IsDelta && base != nil {
		return ApplyDeltaChecked(base, q)
	}
	return q.DecompressChecked()
}

// SubscribeField returns a channel that receives every field published to
// the topic on the given hub. The channel is buffered (size 4); if a
// subscriber is slow, updates are dropped to avoid blocking publishers.
// Subscribers must treat received *Field values as read-only.
//
// Subscriptions are scoped to the (hub, topic) pair. Calling SubscribeField
// twice on the same hub/topic returns two independent channels.
//
// Use SubscribeFieldWithCancel for subscribers with a shorter lifetime
// than the topic.
func SubscribeField(h Broadcaster, topic string) <-chan *Field {
	ch := make(chan *Field, 4)
	state := topicStateFor(h, topic)
	state.mu.Lock()
	state.subscribers = append(state.subscribers, ch)
	if state.last != nil {
		state.resync = true
		select {
		case ch <- cloneField(state.last):
		default:
		}
	}
	state.mu.Unlock()

	return ch
}

// UnsubscribeField stops delivery on a channel returned by SubscribeField.
// The caller can still drain buffered updates. Repeated calls are safe.
func UnsubscribeField(h Broadcaster, topic string, ch <-chan *Field) {
	state := existingTopic(normalize(h), topic)
	if state == nil || ch == nil {
		return
	}
	state.mu.Lock()
	defer state.mu.Unlock()
	for i, subscriber := range state.subscribers {
		if subscriber == ch {
			last := len(state.subscribers) - 1
			state.subscribers[i] = state.subscribers[last]
			state.subscribers[last] = nil
			state.subscribers = state.subscribers[:last]
			return
		}
	}
}

// existingTopic returns the state of a topic, or nil. The deferred unlock keeps
// the streams of other hubs working when h is not a valid map key.
func existingTopic(h Broadcaster, topic string) *topicState {
	streams.mu.Lock()
	defer streams.mu.Unlock()
	return streams.topics[h][topic]
}

// SubscribeFieldWithCancel returns a channel and a function that unsubscribes it.
func SubscribeFieldWithCancel(h Broadcaster, topic string) (<-chan *Field, func()) {
	ch := SubscribeField(h, topic)
	return ch, func() { UnsubscribeField(h, topic, ch) }
}
