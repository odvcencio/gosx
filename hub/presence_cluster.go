package hub

import (
	"maps"
	"slices"
	"strings"
	"time"
)

type remotePresence struct {
	members []ClientInfo
	expires time.Time
}

// local copies this node's members, sorted by ID.
func (p *Presence) local() []ClientInfo {
	p.mu.RLock()
	defer p.mu.RUnlock()
	out := make([]ClientInfo, 0, len(p.members))
	for _, m := range p.members {
		out = append(out, *m)
	}
	slices.SortFunc(out, func(a, b ClientInfo) int { return strings.Compare(a.ID, b.ID) })
	return out
}

// setRemote replaces one node's members and reports whether they changed.
func (p *Presence) setRemote(node string, members []ClientInfo, expires time.Time) bool {
	members = slices.Clone(members)
	for i := range members {
		members[i].Node = node
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	old, ok := p.remote[node]
	changed := !slices.EqualFunc(old.members, members, func(a, b ClientInfo) bool {
		return a.ID == b.ID && maps.Equal(a.Meta, b.Meta)
	}) || (ok && !time.Now().Before(old.expires))
	if len(members) == 0 {
		delete(p.remote, node)
		return changed
	}
	if p.remote == nil {
		p.remote = make(map[string]remotePresence)
	}
	p.remote[node] = remotePresence{members: members, expires: expires}
	return changed
}

// expire drops nodes whose lease ran out and reports whether any did.
func (p *Presence) expire(now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	changed := false
	for node, r := range p.remote {
		if !now.Before(r.expires) {
			delete(p.remote, node)
			changed = true
		}
	}
	return changed
}

// SetPresenceMeta replaces the Meta shown for one local client in Presence on
// every node. It returns false when the client is not connected here.
func (h *Hub) SetPresenceMeta(clientID string, meta map[string]string) bool {
	p := h.presence
	p.mu.Lock()
	old, ok := p.members[clientID]
	if ok {
		// Replace, not mutate: List hands out the previous pointer.
		next := *old
		next.Meta = maps.Clone(meta)
		p.members[clientID] = &next
	}
	p.mu.Unlock()
	if ok {
		if c := h.cluster.Load(); c != nil {
			c.markPresence()
		}
	}
	return ok
}

// OnPresenceChange registers fn to run when clients on another node appear,
// change or leave, including when that node's lease expires. Local changes
// already run the join and leave handlers. fn must not block; use
// BroadcastWhere to tell local clients only, since every node runs its own.
func (h *Hub) OnPresenceChange(fn func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.presenceHooks = append(h.presenceHooks, fn)
}

func (h *Hub) presenceChanged() {
	h.mu.RLock()
	hooks := slices.Clone(h.presenceHooks)
	h.mu.RUnlock()
	for _, fn := range hooks {
		h.invokeHandler(func(*Context) { fn() }, &Context{Hub: h, Event: "__presence"})
	}
}

// OnStateChange registers fn to run when another node's SetState changes a
// key, including when this node reloads the stored state. fn must not block.
func (h *Hub) OnStateChange(fn func(key string)) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.stateHooks = append(h.stateHooks, fn)
}

func (h *Hub) stateChanged(key string) {
	h.mu.RLock()
	hooks := slices.Clone(h.stateHooks)
	h.mu.RUnlock()
	for _, fn := range hooks {
		h.invokeHandler(func(*Context) { fn(key) }, &Context{Hub: h, Event: "__state"})
	}
}
