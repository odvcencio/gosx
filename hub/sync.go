package hub

import (
	"encoding/json"
	"fmt"
	"log"
	"sync"
	"time"

	"m31labs.dev/gosx/crdt"
	crdtsync "m31labs.dev/gosx/crdt/sync"
)

type syncedDoc struct {
	name        string
	prefix      byte
	doc         *crdt.Doc
	unsubscribe func()
}

// BinaryAuthorizer decides whether an inbound binary CRDT sync frame
// (a client -> server ReceiveSyncMessage) from client for the SyncDoc
// registered as docName should be applied. Return false to drop the frame
// instead of merging it into the document.
//
// This gate covers INBOUND application only. It has no effect on
// broadcastSyncDoc — server -> client sync fan-out (including the initial
// bootstrap frame queued by initClientSync) is never gated, so read-only
// clients keep receiving live convergent state; only their own writes can be
// refused.
//
// If no authorizer is installed (the default), every joined client may push
// inbound sync for every registered SyncDoc, matching the hub's behavior
// before this hook existed. Install one with Hub.SetBinaryAuthorizer for any
// SyncDoc whose server-side application must be restricted per client (e.g.
// a per-connection read/write permission resolved at WebSocket upgrade
// time — see m31labs.dev/kiln/collab.Session's CanWrite wiring).
type BinaryAuthorizer func(client *Client, docName string) bool

// BinaryReadAuthorizer decides whether a client may receive a registered
// document during bootstrap and subsequent server-to-client broadcasts. A nil
// authorizer preserves the historical allow-all behavior.
type BinaryReadAuthorizer func(client *Client, docName string) bool

// BinaryChangeAuthorizer validates the concrete CRDT changes carried by an
// inbound sync frame before the document merges them. It is intended for
// actor binding, capability checks, and per-change audit policy that cannot be
// enforced by the document-level BinaryAuthorizer alone. Returning an error
// rejects the complete frame without mutating the document or peer sync state.
// Frames that carry only sync heads/need metadata are passed with no changes.
type BinaryChangeAuthorizer func(client *Client, docName string, changes []crdt.Change) error

// BinaryMessageHandler may consume an application-defined binary frame before
// the CRDT sync-prefix dispatcher sees it. It must return true only for frames
// it recognizes. Connection metadata remains immutable and available through
// client.Metadata, so application protocols can bind frames to authenticated
// actors without carrying identity in the payload.
type BinaryMessageHandler func(client *Client, data []byte) bool

type peerDocument struct {
	binding     *syncedDoc
	state       *crdtsync.State
	cursor      uint64
	cursorKnown bool
}
type peerSyncState struct {
	mu    sync.Mutex
	state map[byte]peerDocument
	// Presence owns the retry worker. The bit records another dropped
	// message while the worker was running, including during its last send.
	retrying map[*syncedDoc]bool
}

func newPeerSyncState() *peerSyncState {
	return &peerSyncState{state: make(map[byte]peerDocument), retrying: make(map[*syncedDoc]bool)}
}
func (p *peerSyncState) beginRetry(binding *syncedDoc) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	_, active := p.retrying[binding]
	p.retrying[binding] = active
	return !active
}
func (p *peerSyncState) finishRetry(binding *syncedDoc) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.retrying[binding] {
		p.retrying[binding] = false
		return false
	}
	delete(p.retrying, binding)
	return true
}

func (p *peerSyncState) docState(binding *syncedDoc) *crdtsync.State {
	p.mu.Lock()
	defer p.mu.Unlock()
	if v := p.state[binding.prefix]; v.binding == binding {
		return v.state
	}
	value := crdtsync.NewState()
	p.state[binding.prefix] = peerDocument{binding: binding, state: value}
	return value
}

// deltaState returns a peer's outbound delta state and its last queued history
// cursor. If compaction has passed that cursor, discard all incremental peer
// knowledge so the next message bootstraps the complete retained history.
func (p *peerSyncState) deltaState(binding *syncedDoc) (*crdtsync.State, uint64, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	value := p.state[binding.prefix]
	if value.binding != binding {
		value = peerDocument{binding: binding, state: crdtsync.NewState()}
		p.state[binding.prefix] = value
	}
	return value.state, value.cursor, value.cursorKnown
}

func (p *peerSyncState) resetDelta(binding *syncedDoc, previous *crdtsync.State) *crdtsync.State {
	p.mu.Lock()
	defer p.mu.Unlock()
	value := p.state[binding.prefix]
	if value.binding != binding || value.state != previous {
		return value.state
	}
	value.state = crdtsync.NewState()
	value.cursor, value.cursorKnown = 0, false
	p.state[binding.prefix] = value
	return value.state
}

func (p *peerSyncState) noteCursor(binding *syncedDoc, state *crdtsync.State, cursor uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	value := p.state[binding.prefix]
	if value.binding == binding && value.state == state && (!value.cursorKnown || cursor > value.cursor) {
		value.cursor, value.cursorKnown = cursor, true
		p.state[binding.prefix] = value
	}
}

func (p *peerSyncState) forget(binding *syncedDoc) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.state[binding.prefix].binding == binding {
		delete(p.state, binding.prefix)
	}
}

// SetBinaryAuthorizer installs fn as the hub's inbound binary sync gate (see
// BinaryAuthorizer). Passing nil removes any previously installed authorizer,
// reverting to allow-all for inbound sync. Safe to call at any time,
// including before any SyncDoc registration or client connection.
func (h *Hub) SetBinaryAuthorizer(fn BinaryAuthorizer) {
	h.syncMu.Lock()
	defer h.syncMu.Unlock()
	h.binaryAuthorizer = fn
}

func (h *Hub) SetBinaryReadAuthorizer(fn BinaryReadAuthorizer) {
	h.syncMu.Lock()
	defer h.syncMu.Unlock()
	h.binaryReadAuthorizer = fn
}

// SetBinaryChangeAuthorizer installs the pre-merge change-level sync gate.
// Passing nil restores the default behavior after any document-level gate.
func (h *Hub) SetBinaryChangeAuthorizer(fn BinaryChangeAuthorizer) {
	h.syncMu.Lock()
	defer h.syncMu.Unlock()
	h.binaryChangeAuthorizer = fn
}

func (h *Hub) SetBinaryMessageHandler(fn BinaryMessageHandler) {
	h.syncMu.Lock()
	defer h.syncMu.Unlock()
	h.binaryMessageHandler = fn
}

// SyncDoc registers a CRDT document for binary sync on this hub.
func (h *Hub) SyncDoc(name string, doc *crdt.Doc) {
	if name == "" || doc == nil {
		return
	}

	h.syncMu.Lock()
	prefix, ok := h.syncDocName[name]
	if !ok {
		prefix, ok = h.nextFreeSyncPrefixLocked()
		if !ok {
			h.syncMu.Unlock()
			return
		}
		h.syncDocName[name] = prefix
	}
	oldBinding := h.syncDocs[prefix]
	binding := &syncedDoc{name: name, prefix: prefix, doc: doc}
	h.syncDocs[prefix] = binding
	h.syncMu.Unlock()
	if oldBinding != nil && oldBinding.unsubscribe != nil {
		oldBinding.unsubscribe()
	}

	if c := h.cluster.Load(); c != nil && (oldBinding == nil || oldBinding.doc != doc) {
		c.ownActor(name, doc)
	}

	unsubscribe := doc.OnChangeCancel(func(_ []crdt.Patch) {
		h.broadcastSyncDoc(binding)
		if c := h.cluster.Load(); c != nil {
			c.markDoc(name)
		}
	})
	h.syncMu.Lock()
	installed := h.syncDocs[prefix] == binding
	if installed {
		binding.unsubscribe = unsubscribe
	}
	h.syncMu.Unlock()
	if !installed {
		unsubscribe()
	}
	if c := h.cluster.Load(); c != nil {
		c.markDoc(name)
	}
}

func (h *Hub) syncBinding(name string) *syncedDoc {
	h.syncMu.RLock()
	defer h.syncMu.RUnlock()
	prefix, ok := h.syncDocName[name]
	if !ok {
		return nil
	}
	return h.syncDocs[prefix]
}

func (h *Hub) nextFreeSyncPrefixLocked() (byte, bool) {
	for offset := 0; offset < 255; offset++ {
		candidate := byte((int(h.nextSyncDoc)+offset)%255 + 1)
		if _, used := h.syncDocs[candidate]; used {
			continue
		}
		h.nextSyncDoc = candidate
		return candidate, true
	}
	return 0, false
}

// UnsyncDoc removes a document from binary synchronization and releases its
// wire prefix for reuse. Existing clients also forget the prefix's peer state,
// so a later document cannot inherit stale heads or Bloom filters.
func (h *Hub) UnsyncDoc(name string) bool {
	if name == "" {
		return false
	}
	h.syncMu.Lock()
	prefix, ok := h.syncDocName[name]
	binding := h.syncDocs[prefix]
	if ok {
		delete(h.syncDocName, name)
		delete(h.syncDocs, prefix)

	}
	h.syncMu.Unlock()
	if !ok {
		return false
	}
	if c := h.cluster.Load(); c != nil {
		defer c.forgetDoc(name)
	}
	if binding != nil && binding.unsubscribe != nil {
		binding.unsubscribe()
	}
	h.mu.RLock()
	clients := make([]*Client, 0, len(h.clients))
	for _, client := range h.clients {
		clients = append(clients, client)
	}
	h.mu.RUnlock()
	for _, client := range clients {
		if client.syncStates != nil {
			client.syncStates.forget(binding)
		}
	}
	return true
}

// readLimitFor returns the inbound frame allowance for one connection.
//
// A CRDT bootstrap frame can reach megabytes, so a connection that may push
// sync needs a large allowance. Every other connection keeps maxMessageSize.
//
// The earlier code read the allowance from the hub, not the connection, so
// registering a single SyncDoc opened a 16 MiB frame allowance to every
// connected client, including clients that touch no document. That is the
// amplification this function removes.
//
// The gate is the inbound BinaryAuthorizer, because only a client that may
// apply inbound sync can profit from a large inbound frame. Two limits follow
// from that choice, and both are deliberate:
//
//   - With no BinaryAuthorizer installed the hub is allow-all, so every
//     connection gets the large allowance. Install an authorizer to shrink the
//     surface to the clients that write.
//   - The allowance is fixed when the connection is accepted. A SyncDoc
//     registered later does not raise the allowance of a live connection, and
//     a revoked authorization does not lower it. Register documents and
//     install the authorizer before serving.
//
// Set Hub.MaxSyncMessageSize to change the large allowance.
func (h *Hub) readLimitFor(client *Client) int64 {
	h.syncMu.RLock()
	names := make([]string, 0, len(h.syncDocs))
	for _, binding := range h.syncDocs {
		names = append(names, binding.name)
	}
	authorizer := h.binaryAuthorizer
	h.syncMu.RUnlock()

	if len(names) == 0 {
		return maxMessageSize
	}
	if authorizer != nil {
		allowed := false
		for _, name := range names {
			if authorizer(client, name) {
				allowed = true
				break
			}
		}
		if !allowed {
			return maxMessageSize
		}
	}
	limit := h.MaxSyncMessageSize
	if limit <= 0 {
		limit = defaultSyncMessageSize
	}
	return int64(limit)
}

func (h *Hub) initClientSync(client *Client) {
	h.syncMu.RLock()
	docs := make([]*syncedDoc, 0, len(h.syncDocs))
	for _, binding := range h.syncDocs {
		docs = append(docs, binding)
	}
	h.syncMu.RUnlock()

	for _, binding := range docs {
		h.queueSyncMessage(client, binding)
	}
}

type syncQueueResult int

const (
	syncQueued syncQueueResult = iota
	syncDropped
	syncDone
)

func (h *Hub) queueSyncMessage(client *Client, binding *syncedDoc) {
	if h.queueSyncMessageResult(client, binding) == syncDropped &&
		client.syncStates.beginRetry(binding) {
		go h.retrySyncMessage(client, binding)
	}
}

// queueSyncMessageResult generates and enqueues one sync frame. A frame
// dropped because the client's binary queue is full invalidates the peer
// sync state (GenerateSyncMessage already marked it sent) so the retry can
// regenerate it, and reports syncDropped so the caller schedules that retry.
func (h *Hub) queueSyncMessageResult(client *Client, binding *syncedDoc) syncQueueResult {
	if client == nil || binding == nil || client.syncStates == nil {
		return syncDone
	}
	h.syncMu.RLock()
	authorizer := h.binaryReadAuthorizer
	h.syncMu.RUnlock()
	if authorizer != nil && !authorizer(client, binding.name) {
		return syncDone
	}
	// A prefix can be reassigned during backoff or authorization.
	h.syncMu.RLock()
	if h.syncDocs[binding.prefix] != binding {
		h.syncMu.RUnlock()
		return syncDone
	}
	state, peerCursor, cursorKnown := client.syncStates.deltaState(binding)
	h.syncMu.RUnlock()
	msg, ok, minCursor, cursor := binding.doc.GenerateSyncMessageWithCursor(state)
	if cursorKnown && peerCursor < minCursor {
		// A stale peer cursor requires a complete bootstrap. Replaying retained
		// changes is the available wire fallback; it only carries entries in
		// the retained history window.
		state = client.syncStates.resetDelta(binding, state)
		msg, ok, _, cursor = binding.doc.GenerateSyncMessageWithCursor(state)
	}
	if !ok {
		return syncDone
	}
	payload := append([]byte{binding.prefix}, msg...)
	h.syncMu.RLock()
	if h.syncDocs[binding.prefix] != binding {
		h.syncMu.RUnlock()
		return syncDone
	}
	sent, dropped, event, publish := client.offer(payload, true)
	h.syncMu.RUnlock()
	client.reportOffer(true, dropped, event, publish, nil)
	switch {
	case sent:
		client.syncStates.noteCursor(binding, state, cursor)
		return syncQueued
	case dropped:
		client.syncStates.forget(binding)
		return syncDropped
	default:
		return syncDone
	}
}

// retrySyncMessage redelivers a dropped sync frame with capped backoff until
// it is queued, the client is gone, or there is nothing left to send.
func (h *Hub) retrySyncMessage(client *Client, binding *syncedDoc) {
	backoff := 10 * time.Millisecond
	for {
		time.Sleep(backoff)
		if h.queueSyncMessageResult(client, binding) != syncDropped && client.syncStates.finishRetry(binding) {
			return
		}
		backoff *= 2
		if backoff > 250*time.Millisecond {
			backoff = 250 * time.Millisecond
		}
	}
}

func (h *Hub) broadcastSyncDoc(binding *syncedDoc) {
	h.syncMu.RLock()
	current := h.syncDocs[binding.prefix] == binding
	h.syncMu.RUnlock()
	if !current {
		return
	}

	h.mu.RLock()
	clients := make([]*Client, 0, len(h.clients))
	for _, client := range h.clients {
		clients = append(clients, client)
	}
	h.mu.RUnlock()

	for _, client := range clients {
		h.queueSyncMessage(client, binding)
	}
}

func (h *Hub) handleBinaryMessage(client *Client, data []byte) {
	if client == nil || len(data) < 2 {
		return
	}
	h.syncMu.RLock()
	applicationHandler := h.binaryMessageHandler
	h.syncMu.RUnlock()
	if applicationHandler != nil && applicationHandler(client, data) {
		return
	}

	prefix := data[0]
	h.syncMu.RLock()
	binding := h.syncDocs[prefix]
	authorizer := h.binaryAuthorizer
	changeAuthorizer := h.binaryChangeAuthorizer
	h.syncMu.RUnlock()
	if binding == nil {
		h.sendCRDTError(client, prefix, fmt.Errorf("unknown crdt doc %d", prefix))
		return
	}
	if authorizer != nil && !authorizer(client, binding.name) {
		log.Printf("[hub/%s] dropped unauthorized inbound sync for doc %q from client %s", h.name, binding.name, client.ID)
		h.sendCRDTError(client, prefix, fmt.Errorf("not authorized to sync doc %q", binding.name))
		return
	}
	if changeAuthorizer != nil {
		changes, err := decodeSyncChanges(data[1:])
		if err != nil {
			h.sendCRDTError(client, prefix, err)
			return
		}
		if err := changeAuthorizer(client, binding.name, changes); err != nil {
			log.Printf("[hub/%s] dropped unauthorized CRDT changes for doc %q from client %s: %v", h.name, binding.name, client.ID, err)
			h.sendCRDTError(client, prefix, err)
			return
		}
	}

	h.syncMu.RLock()
	if h.syncDocs[prefix] != binding {
		h.syncMu.RUnlock()
		return
	}
	state := client.syncStates.docState(binding)
	h.syncMu.RUnlock()
	if err := binding.doc.ReceiveSyncMessage(state, data[1:]); err != nil {
		h.sendCRDTError(client, prefix, err)
		return
	}
	h.broadcastSyncDoc(binding)
}

func decodeSyncChanges(data []byte) ([]crdt.Change, error) {
	message, err := crdtsync.DecodeMessage(data)
	if err != nil {
		return nil, fmt.Errorf("decode sync frame for authorization: %w", err)
	}
	changes := make([]crdt.Change, 0, len(message.Changes))
	for _, chunk := range message.Changes {
		change, err := crdt.DecodeChangeChunk(chunk)
		if err != nil {
			return nil, fmt.Errorf("decode sync change for authorization: %w", err)
		}
		changes = append(changes, change)
	}
	return changes, nil
}

func (h *Hub) sendCRDTError(client *Client, prefix byte, err error) {
	if client == nil {
		return
	}
	payload, _ := json.Marshal(Message{
		Event: "__crdt_error",
		Data: mustMarshal(map[string]any{
			"doc":   prefix,
			"error": err.Error(),
		}),
	})
	client.trySend(payload)
}
