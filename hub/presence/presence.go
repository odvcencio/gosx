// Package presence coordinates race-free collaborator presence and document
// revision watermarks on top of a GoSX realtime Hub.
package presence

import (
	"context"
	"encoding/json"
	"maps"
	"strings"
	"sync"

	"m31labs.dev/gosx/hub"
)

// Peer describes one active collaborator connected to a tracked Hub.
type Peer struct {
	ID     string            `json:"id"`
	UserID string            `json:"user_id,omitempty"`
	Name   string            `json:"name"`
	Role   string            `json:"role,omitempty"`
	Focus  string            `json:"shot,omitempty"`
	Extra  map[string]string `json:"extra,omitempty"`
}

// Config configures a presence Tracker attached to an existing Hub.
type Config struct {
	DocumentID      string // included as "project_id" in snapshots
	InitialRevision int
	PresenceEvent   string // defaults to "presence"
	UpdateEvent     string // defaults to "board"
	FocusEvent      string // inbound client event name; defaults to "focus"
	FocusField      string // JSON field inside FocusEvent data; defaults to "shot"
	FocusMetaKey    string // initial metadata key; defaults to FocusField
}

// Tracker maintains live collaborator metadata and monotonic document revisions
// without emitting partially-joined peers during concurrent WebSocket connects.
type Tracker struct {
	hub *hub.Hub
	cfg Config

	// sendMu orders building a snapshot with sending it, on a shared hub.
	sendMu sync.Mutex

	mu       sync.Mutex
	revision int
	peers    map[string]Peer
}

// New attaches join, leave, and focus listeners to h and returns a Tracker.
func New(h *hub.Hub, cfg Config) *Tracker {
	if cfg.PresenceEvent == "" {
		cfg.PresenceEvent = "presence"
	}
	if cfg.UpdateEvent == "" {
		cfg.UpdateEvent = "board"
	}
	if cfg.FocusEvent == "" {
		cfg.FocusEvent = "focus"
	}
	if cfg.FocusField == "" {
		cfg.FocusField = "shot"
	}
	if cfg.FocusMetaKey == "" {
		cfg.FocusMetaKey = cfg.FocusField
	}
	t := &Tracker{
		hub:      h,
		cfg:      cfg,
		revision: cfg.InitialRevision,
		peers:    map[string]Peer{},
	}
	h.On("join", func(ctx *hub.Context) {
		if ctx != nil && ctx.Client != nil {
			userID, _ := ctx.Client.Metadata("user_id")
			name, _ := ctx.Client.Metadata("name")
			role, _ := ctx.Client.Metadata("role")
			focus, _ := ctx.Client.Metadata(cfg.FocusMetaKey)
			t.mu.Lock()
			t.peers[ctx.Client.ID] = Peer{
				ID:     ctx.Client.ID,
				UserID: userID,
				Name:   name,
				Role:   role,
				Focus:  focus,
			}
			t.mu.Unlock()
			t.share(ctx.Client.ID)
		}
		t.BroadcastPresence("", "")
	})
	h.On("leave", func(ctx *hub.Context) {
		if ctx != nil && ctx.Client != nil {
			t.mu.Lock()
			delete(t.peers, ctx.Client.ID)
			t.mu.Unlock()
		}
		t.BroadcastPresence("", "")
	})
	h.On(cfg.FocusEvent, func(ctx *hub.Context) {
		if ctx == nil || ctx.Client == nil {
			return
		}
		var payload map[string]string
		if json.Unmarshal(ctx.Data, &payload) != nil {
			return
		}
		focus := strings.TrimSpace(payload[cfg.FocusField])
		userID, _ := ctx.Client.Metadata("user_id")
		name, _ := ctx.Client.Metadata("name")
		role, _ := ctx.Client.Metadata("role")
		t.mu.Lock()
		entry := t.peers[ctx.Client.ID]
		entry.ID = ctx.Client.ID
		if entry.UserID == "" {
			entry.UserID = userID
		}
		if entry.Name == "" {
			entry.Name = name
		}
		if entry.Role == "" {
			entry.Role = role
		}
		entry.Focus = focus
		t.peers[ctx.Client.ID] = entry
		actor := entry.Name
		t.mu.Unlock()
		t.share(ctx.Client.ID)
		t.BroadcastPresence(actor, focus)
	})
	// A change on another node: tell this node's clients only.
	h.OnPresenceChange(func() { t.send(cfg.PresenceEvent, "", "") })
	h.OnStateChange(func(key string) {
		if key != t.revisionKey() {
			return
		}
		note := t.shared()
		t.send(cfg.UpdateEvent, note.Actor, note.Focus)
	})
	return t
}

// revisionNote is the revision watermark the nodes of a hub share.
type revisionNote struct {
	Revision int    `json:"revision"`
	Actor    string `json:"actor,omitempty"`
	Focus    string `json:"focus,omitempty"`
}

func (t *Tracker) revisionKey() string { return "gosx.presence.revision:" + t.cfg.DocumentID }

func (t *Tracker) clustered() bool { return t.hub.NodeID() != "" }

// shared reads the cluster's watermark and raises the local one to it.
func (t *Tracker) shared() revisionNote {
	var note revisionNote
	if !t.clustered() || !t.hub.GetStateInto(t.revisionKey(), &note) {
		return revisionNote{}
	}
	t.mu.Lock()
	t.revision = max(t.revision, note.Revision)
	t.mu.Unlock()
	return note
}

// send broadcasts a snapshot. With a backplane it goes to this node's clients
// only: a node's list can lag another's, so each node builds its own.
func (t *Tracker) send(event, actor, focus string) {
	if !t.clustered() {
		t.hub.Broadcast(event, t.Snapshot(actor, focus))
		return
	}
	t.sendMu.Lock()
	defer t.sendMu.Unlock()
	t.hub.BroadcastWhere(event, t.Snapshot(actor, focus), func(*hub.Client) bool { return true })
}

// share publishes one local peer's identity, so other nodes' snapshots list it.
func (t *Tracker) share(clientID string) {
	if !t.clustered() {
		return
	}
	t.mu.Lock()
	peer, ok := t.peers[clientID]
	t.mu.Unlock()
	if !ok {
		return
	}
	// Keep what the application put there with SetPresenceMeta.
	meta := map[string]string{}
	for _, info := range t.hub.Presence().List() {
		if info.ID == clientID {
			maps.Copy(meta, info.Meta)
		}
	}
	meta["name"], meta["user_id"], meta["role"], meta[t.cfg.FocusMetaKey] = peer.Name, peer.UserID, peer.Role, peer.Focus
	t.hub.SetPresenceMeta(clientID, meta)
}

// Hub returns the underlying GoSX Hub.
func (t *Tracker) Hub() *hub.Hub { return t.hub }

// Snapshot returns the current presence payload. Peers whose concurrent join
// callback has not yet populated identity metadata are skipped until ready.
func (t *Tracker) Snapshot(actor, focus string) map[string]any {
	t.shared()
	clients := t.hub.Presence().List()
	t.mu.Lock()
	rev := t.revision
	collaborators := make([]Peer, 0, len(clients))
	for _, info := range clients {
		if known, ok := t.peers[info.ID]; ok && known.Name != "" {
			collaborators = append(collaborators, known)
			continue
		}
		if name := info.Meta["name"]; name != "" {
			collaborators = append(collaborators, Peer{
				ID:     info.ID,
				UserID: info.Meta["user_id"],
				Name:   name,
				Role:   info.Meta["role"],
				Focus:  info.Meta[t.cfg.FocusMetaKey],
			})
		}
	}
	t.mu.Unlock()

	payload := map[string]any{
		"project_id":    t.cfg.DocumentID,
		"revision":      rev,
		"connected":     len(collaborators),
		"collaborators": collaborators,
	}
	if actor != "" {
		payload["actor"] = actor
	}
	if focus != "" {
		payload[t.cfg.FocusField] = focus
	}
	return payload
}

// ActivePeers returns a copy of all currently identified peers.
func (t *Tracker) ActivePeers() []Peer {
	snap := t.Snapshot("", "")
	peers, _ := snap["collaborators"].([]Peer)
	return peers
}

// BroadcastPresence broadcasts the current presence snapshot to all peers. On
// a hub with a backplane it reaches this node's clients; other nodes send their
// own snapshot when presence changes, without actor and focus.
func (t *Tracker) BroadcastPresence(actor, focus string) {
	t.send(t.cfg.PresenceEvent, actor, focus)
}

// PublishRevision advances the monotonic revision watermark and broadcasts an
// update event to connected peers on every node.
func (t *Tracker) PublishRevision(revision int, actor, focus string) {
	t.shared()
	t.mu.Lock()
	if revision > t.revision {
		t.revision = revision
	}
	revision = t.revision
	t.mu.Unlock()
	if t.clustered() {
		t.hub.SetState(t.revisionKey(), revisionNote{Revision: revision, Actor: actor, Focus: focus})
	}
	t.send(t.cfg.UpdateEvent, actor, focus)
}

// Close shuts down the underlying Hub cleanly.
func (t *Tracker) Close(ctx context.Context) error {
	return t.hub.Close(ctx)
}
