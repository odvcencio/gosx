package hub

import (
	"encoding/json"
	"fmt"
)

// Filter decides whether one local client receives a BroadcastFilter. It must
// not block. args is the JSON the sender passed.
type Filter func(client *Client, args json.RawMessage) bool

// RegisterFilter names a filter. Register the same filters on every node:
// a node without the named filter delivers that broadcast to nobody. A nil fn
// removes the name.
func (h *Hub) RegisterFilter(name string, fn Filter) {
	if name == "" {
		return
	}
	h.filterMu.Lock()
	defer h.filterMu.Unlock()
	if fn == nil {
		delete(h.filters, name)
		return
	}
	if h.filters == nil {
		h.filters = make(map[string]Filter)
	}
	h.filters[name] = fn
}

func (h *Hub) filterPredicate(name string, args json.RawMessage) func(*Client) bool {
	h.filterMu.RLock()
	fn := h.filters[name]
	h.filterMu.RUnlock()
	if fn == nil {
		return nil
	}
	return func(c *Client) bool { return fn(c, args) }
}

// BroadcastFilter sends an event to the clients, on every node, that the named
// filter accepts. args is encoded as JSON and passed to the filter. Like
// BroadcastWhere it is never latched.
func (h *Hub) BroadcastFilter(event string, data any, filter string, args any) error {
	raw, err := json.Marshal(args)
	if err != nil {
		return fmt.Errorf("hub: encode filter arguments: %w", err)
	}
	predicate := h.filterPredicate(filter, raw)
	if predicate == nil {
		return fmt.Errorf("hub: filter %q is not registered", filter)
	}
	msg, err := encodeMessage(event, data)
	if err != nil {
		return err
	}
	sent, dropped := h.fanout(msg, false, predicate)
	h.observeConcurrent(func(o Observer) { o.Broadcast(h, sent, dropped) })
	if c := h.cluster.Load(); c != nil {
		c.publish(Envelope{Kind: EnvelopeFilter, Key: event, Data: msg, Filter: filter, Args: raw}, nil)
	}
	return nil
}
