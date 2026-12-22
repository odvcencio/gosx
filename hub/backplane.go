package hub

import (
	"context"
	"encoding/json"
	"errors"
	"time"
)

// ErrBackplaneUnavailable reports that a backplane cannot be reached.
var ErrBackplaneUnavailable = errors.New("hub: backplane unavailable")

// Version orders writes to a latched topic or a shared state key across nodes.
// The newest Stamp wins; Node breaks ties, so every node picks the same value.
type Version struct {
	Stamp uint64 `json:"stamp"`
	Node  string `json:"node"`
}

// Newer reports whether v replaces other.
func (v Version) Newer(other Version) bool {
	if v.Stamp != other.Stamp {
		return v.Stamp > other.Stamp
	}
	return v.Node > other.Node
}

// EnvelopeKind says what an Envelope carries.
type EnvelopeKind uint8

const (
	EnvelopeBroadcast EnvelopeKind = iota + 1 // Data is an encoded Message
	EnvelopeBinary                            // Data is a binary frame
	EnvelopeFilter                            // Data is a Message for a named filter
	EnvelopeSend                              // Data is a Message for client Key
	EnvelopeState                             // Data is the JSON value of state key Key
	EnvelopePresence                          // Members lists the node's clients
	EnvelopeChanges                           // Data is a CRDT sync message with new changes
	EnvelopeSync                              // Data is a CRDT reconciliation message
)

// Envelope is one message between the nodes of a hub. Node and Seq identify it:
// a node ignores its own envelopes and drops duplicates, and a gap in Seq
// makes the receiver reload from the backplane's store.
type Envelope struct {
	Node    string          `json:"node"`
	Seq     uint64          `json:"seq"`
	Kind    EnvelopeKind    `json:"kind"`
	Key     string          `json:"key,omitempty"` // event, state key, client ID or document name
	Data    []byte          `json:"data,omitempty"`
	Filter  string          `json:"filter,omitempty"`
	Args    json.RawMessage `json:"args,omitempty"`
	Latched bool            `json:"latched,omitempty"`
	Version Version         `json:"version,omitzero"`
	To      string          `json:"to,omitempty"` // only this node handles it
	Hops    uint8           `json:"hops,omitempty"`
	// More marks a sync message part that further parts follow.
	More    bool         `json:"more,omitempty"`
	Members []ClientInfo `json:"members,omitempty"`
}

// EntryKind separates the two sets of stored values.
type EntryKind uint8

const (
	// EntryLatch is the latched message of a channel.
	EntryLatch EntryKind = iota + 1
	// EntryState is one shared state value.
	EntryState
)

// Entry is one stored latched message or shared state value.
type Entry struct {
	Kind    EntryKind `json:"kind"`
	Key     string    `json:"key"`
	Value   []byte    `json:"value"`
	Version Version   `json:"version"`
}

// NodePresence is one node's clients. TTL is the time left on its lease.
type NodePresence struct {
	Node    string
	Members []ClientInfo
	TTL     time.Duration
}

// Sink receives from a subscription. Calls are never concurrent for one
// subscription.
//
// A backplane that keeps large payloads apart from its messages may ask a sink
// with a Wants(Envelope) bool method whether to fetch one, and deliver the
// envelope without Data and Members when it says no. The hub's sink has one.
type Sink interface {
	// Deliver handles one envelope, in the order it was published.
	Deliver(Envelope)
	// Status reports that the subscription dropped (up false) or returned.
	// Envelopes published while it was down are lost.
	Status(up bool, err error)
}

// Subscription is a live Subscribe call. Close stops delivery.
type Subscription interface{ Close() error }

// Backplane connects the hubs of one name on several servers. A channel is the
// hub name. Implementations must be safe for concurrent use and must honor
// context deadlines. The hub calls them from its own goroutine, so a slow or
// unreachable backplane never delays delivery to local clients.
//
// MemoryBackplane connects hubs in one process. m31labs.dev/gosx/hub/redis
// connects servers.
type Backplane interface {
	// Publish delivers env to every subscriber of channel, in the order one
	// publisher called it. Delivery is at most once.
	Publish(ctx context.Context, channel string, env Envelope) error
	// Subscribe returns once delivery to sink has started. ctx bounds this
	// call only and ends as soon as it returns: the subscription lives until
	// Close, and reports lost and restored delivery through sink.Status.
	Subscribe(ctx context.Context, channel string, sink Sink) (Subscription, error)
	// Put stores entry unless the stored value for its kind and key has a
	// newer Version. Stored entries may expire once no node of the channel has
	// renewed presence for a long time.
	Put(ctx context.Context, channel string, entry Entry) error
	// Entries returns every stored entry of channel.
	Entries(ctx context.Context, channel string) ([]Entry, error)
	// PutPresence replaces node's clients and renews its lease for ttl.
	PutPresence(ctx context.Context, channel, node string, members []ClientInfo, ttl time.Duration) error
	// DeletePresence drops node's lease at once.
	DeletePresence(ctx context.Context, channel, node string) error
	// Presence returns the nodes whose lease has not expired.
	Presence(ctx context.Context, channel string) ([]NodePresence, error)
}
