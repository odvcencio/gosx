package hub

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"runtime/debug"
	"slices"
	"sync"
	"time"

	"m31labs.dev/gosx/crdt"
	crdtsync "m31labs.dev/gosx/crdt/sync"
)

// ErrBackplaneInstalled means UseBackplane was already called on this hub.
var ErrBackplaneInstalled = errors.New("hub: backplane already installed")

const (
	clusterQueue = 1024
	// A sync exchange asks for one more missing change per two hops when the
	// Bloom filter wrongly claims a run of them. The limit ends exchanges about
	// history that no node can supply any more.
	clusterMaxHops  = 32
	defaultPresence = 15 * time.Second
	defaultTimeout  = 2 * time.Second

	// A sync message goes out in parts of about syncPart bytes of changes,
	// because a broker drops a subscriber that falls too far behind (Redis: 32
	// MiB of output). One change cannot be split; above maxChange it stays on
	// its node.
	syncPart  = 1 << 20
	maxChange = 8 << 20
	// compactionSlack is how far a document's history must be compacted before
	// its relay state is rebuilt to release the old hashes.
	compactionSlack = 256
)

// BackplaneOptions tunes UseBackplane. Zero values select the defaults.
type BackplaneOptions struct {
	// PresenceTTL is how long this node's clients stay in other nodes'
	// presence after it stops renewing them. Default 15 s. The hub renews,
	// reconciles CRDT documents and retries a failed backplane every third of
	// it.
	PresenceTTL time.Duration
	// Timeout is the deadline of each backplane call, which the implementation
	// must honour; hub/redis does for a *redis.Client. Default 2 s.
	Timeout time.Duration
}

// BackplaneStatus is the health of a hub's backplane link.
type BackplaneStatus struct {
	// Degraded means this node cannot publish or receive. Local delivery
	// continues. Other nodes miss this node's broadcasts until it recovers;
	// latched topics, state, presence and CRDT documents are then repaired.
	Degraded bool
	Err      error
	// Dropped counts envelopes this node never published.
	Dropped uint64
}

// BackplaneObserver is an optional Observer extension. BackplaneChanged runs
// when the backplane becomes degraded or recovers.
type BackplaneObserver interface {
	BackplaneChanged(*Hub, BackplaneStatus)
}

type outbound struct {
	env   Envelope
	entry *Entry // stored before the envelope is published
}

type cluster struct {
	h        *Hub
	b        Backplane
	node     string
	ttl      time.Duration
	timeout  time.Duration
	wake     chan struct{}
	stopping chan struct{}
	done     chan struct{}
	stopOnce sync.Once

	applyMu sync.Mutex // orders applying a stored value with delivering it

	mu       sync.Mutex
	seq      uint64 // taken at send time, so it rises in publish order
	stamp    uint64
	queue    []outbound
	dirty    map[entryID]bool // entries to publish
	retry    map[entryID]bool // entries the store refused; retried each heartbeat
	docs     map[string]bool  // documents with changes to relay
	presence bool             // local presence changed
	resync   bool
	subUp    bool
	pubErr   error
	storeErr error // last write to the store
	readErr  error // last reload from the store
	subErr   error
	degraded bool
	dropped  uint64
	seen     map[string]uint64 // last Seq per remote node
	relay    map[string]*relayState
	refused  map[string]bool // documents already reported for an oversized change

	// presenceMu orders a node's presence message with a reload that may hold
	// an older copy.
	presenceMu sync.Mutex
	heard      map[string]time.Time // last presence message per node

	// Owned by the goroutine that flushes.
	sub        Subscription
	reconciled time.Time
	deadline   time.Time // set while leaving
}

// relayState tracks what a document has already told the other nodes. changes
// is safe for concurrent marking; digest belongs to the loop goroutine.
type relayState struct {
	doc             *crdt.Doc
	changes, digest *crdtsync.State
	floor           uint64 // first history position retained when created

	// mu makes generating and checking a message one step, so two goroutines
	// cannot both encode a change before it is known to be too large.
	mu        sync.Mutex
	oversized [][32]byte        // changes above maxChange
	held      map[[32]byte]bool // those and the changes that depend on them
}

// UseBackplane joins this hub to the hubs of the same name on other nodes. Call
// it once, after Latch, SyncDoc and initial SetState calls and before serving.
// Values set before the call lose to values already in the cluster.
//
// Broadcast, BroadcastBinary, BroadcastFilter, Send, latched topics, SetState,
// Presence and SyncDoc documents then span the nodes. BroadcastWhere,
// BroadcastBinarySnapshot, SendBinary, Disconnect, ClientCount and MaxClients
// stay local. A backplane that is down does not fail the call: the hub starts
// degraded and joins when the backplane returns. Hub.Close leaves the cluster.
func (h *Hub) UseBackplane(b Backplane, opts BackplaneOptions) error {
	if b == nil {
		return nil
	}
	if opts.PresenceTTL <= 0 {
		opts.PresenceTTL = defaultPresence
	}
	if opts.Timeout <= 0 {
		opts.Timeout = defaultTimeout
	}
	var id [8]byte
	if _, err := rand.Read(id[:]); err != nil {
		return err
	}
	c := &cluster{
		h: h, b: b, node: hex.EncodeToString(id[:]), ttl: opts.PresenceTTL, timeout: opts.Timeout,
		wake: make(chan struct{}, 1), stopping: make(chan struct{}), done: make(chan struct{}),
		dirty: map[entryID]bool{}, retry: map[entryID]bool{}, refused: map[string]bool{}, heard: map[string]time.Time{}, docs: map[string]bool{}, seen: map[string]uint64{}, relay: map[string]*relayState{},
		presence: true, subUp: true,
	}
	h.mu.RLock()
	closing, served := h.closing, h.served
	h.mu.RUnlock()
	switch {
	case closing:
		return ErrClosed
	case served:
		return ErrAfterServe
	}
	if !h.cluster.CompareAndSwap(nil, c) {
		return ErrBackplaneInstalled
	}
	c.adoptLocal()
	for _, name := range c.documents() {
		if binding := h.syncBinding(name); binding != nil {
			c.ownActor(name, binding.doc)
		}
	}
	c.subscribe()
	c.reconcile()
	c.flush()
	go c.run()
	return nil
}

// BackplaneStatus reports the backplane link. It is zero without a backplane.
func (h *Hub) BackplaneStatus() BackplaneStatus {
	c := h.cluster.Load()
	if c == nil {
		return BackplaneStatus{}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.statusLocked()
}

// NodeID identifies this hub instance on its backplane, or is empty.
func (h *Hub) NodeID() string {
	if c := h.cluster.Load(); c != nil {
		return c.node
	}
	return ""
}

// adoptLocal notes the values set before the backplane was installed. They are
// defaults: their version is zero, so any value in the cluster replaces them.
// promoteDefaults publishes the ones the cluster turns out to lack.
func (c *cluster) adoptLocal() {
	c.h.stateMu.Lock()
	defer c.h.stateMu.Unlock()
	for key, value := range c.h.state {
		if raw, err := json.Marshal(value); err == nil {
			c.h.stateShared[key] = sharedValue{raw: raw}
		}
	}
}

// promoteDefaults runs after the store was read: a default it has no value for
// gets the oldest real version, so this node writes it.
func (c *cluster) promoteDefaults(stored map[entryID]Version) {
	oldest := Version{Stamp: 1, Node: c.node}
	c.h.latchedMu.Lock()
	for topic, payload := range c.h.latched {
		if _, ok := stored[entryID{EntryLatch, topic}]; !ok && payload != nil && c.h.latchVersions[topic] == (Version{}) {
			c.h.latchVersions[topic] = oldest
		}
	}
	c.h.latchedMu.Unlock()
	c.h.stateMu.Lock()
	defer c.h.stateMu.Unlock()
	for key, shared := range c.h.stateShared {
		if _, ok := stored[entryID{EntryState, key}]; !ok && shared.version == (Version{}) {
			shared.version = oldest
			c.h.stateShared[key] = shared
		}
	}
}

// ownActor gives a shared document this node's own actor. Servers that load
// the same saved bytes would otherwise write as one actor and diverge.
func (c *cluster) ownActor(name string, doc *crdt.Doc) {
	if err := doc.RenewActor(); err != nil {
		log.Printf("[hub/%s] doc %q: commit before sharing: %v", c.h.name, name, err)
	}
}

// version returns a stamp newer than every one this node has issued or seen.
func (c *cluster) version() Version {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.stamp = max(c.stamp+1, uint64(time.Now().UnixNano()))
	return Version{Stamp: c.stamp, Node: c.node}
}

func (c *cluster) observeStamp(v Version) {
	c.mu.Lock()
	c.stamp = max(c.stamp, v.Stamp)
	c.mu.Unlock()
}

func (c *cluster) signal() {
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// publish queues env without blocking. A full queue drops it and skips a
// sequence number, which makes receivers reload.
func (c *cluster) publish(env Envelope, entry *Entry) {
	c.mu.Lock()
	if len(c.queue) >= clusterQueue {
		c.seq++
		c.dropped++
		if entry != nil {
			c.dirty[entryID{entry.Kind, entry.Key}] = true
		}
	} else {
		c.queue = append(c.queue, outbound{env: env, entry: entry})
	}
	c.mu.Unlock()
	c.signal()
}

func (c *cluster) markState(key string) {
	c.mu.Lock()
	c.dirty[entryID{EntryState, key}] = true
	c.mu.Unlock()
	c.signal()
}

func (c *cluster) markPresence() {
	c.mu.Lock()
	c.presence = true
	c.mu.Unlock()
	c.signal()
}

func (c *cluster) markDoc(name string) {
	c.mu.Lock()
	c.docs[name] = true
	c.mu.Unlock()
	c.signal()
}

func (c *cluster) context() (context.Context, context.CancelFunc) {
	d := time.Now().Add(c.timeout)
	if !c.deadline.IsZero() && c.deadline.Before(d) {
		d = c.deadline
	}
	return context.WithDeadline(context.Background(), d)
}

func (c *cluster) isStopping() bool {
	select {
	case <-c.stopping:
		return true
	default:
		return false
	}
}

// yield reports that a send loop should stop: the hub is closing, or the loop
// has done some work and used its slice, so the heartbeat is due a turn.
func (c *cluster) yield(done int, slice time.Time) bool {
	if !c.deadline.IsZero() {
		return !time.Now().Before(c.deadline)
	}
	return c.isStopping() || done > 0 && !time.Now().Before(slice)
}

func (c *cluster) subscribe() {
	ctx, cancel := c.context()
	defer cancel()
	sub, err := c.b.Subscribe(ctx, c.h.name, c)
	if err == nil {
		c.sub = sub
	}
	c.setSubscribed(err == nil, err)
}

func (c *cluster) run() {
	defer close(c.done)
	period := max(c.ttl/3, time.Millisecond)
	ticker := time.NewTicker(period)
	defer ticker.Stop()
	beat := time.Now()
	var later <-chan time.Time
	for {
		select {
		case <-c.stopping:
			c.leave()
			return
		case <-c.wake:
		case <-ticker.C:
		case <-later:
			later = nil
		}
		if c.isStopping() {
			continue
		}
		// Checked on every turn: a busy hub must still renew its lease.
		if time.Since(beat) >= period-period/10 {
			beat = time.Now()
			c.heartbeat()
		}
		// Reloads are spaced, so repeated gaps or failures do not become a
		// stream of full reads.
		wait := min(period, time.Second) - time.Since(c.reconciled)
		c.mu.Lock()
		resync := c.resync && wait <= 0
		if resync {
			c.resync = false
		} else if c.resync && later == nil {
			later = time.After(wait)
		}
		c.mu.Unlock()
		if resync {
			c.reconcile()
		}
		c.flush()
	}
}

func (c *cluster) documents() []string {
	c.h.syncMu.RLock()
	defer c.h.syncMu.RUnlock()
	names := make([]string, 0, len(c.h.syncDocName))
	for name := range c.h.syncDocName {
		names = append(names, name)
	}
	return names
}

func (c *cluster) sendDigests() {
	for _, name := range c.documents() {
		if c.isStopping() || c.sendDigest(name) != nil {
			return
		}
	}
}

func (c *cluster) heartbeat() {
	if c.sub == nil {
		c.subscribe()
	}
	c.mu.Lock()
	for id := range c.retry {
		c.dirty[id] = true
		delete(c.retry, id)
	}
	if c.readErr != nil {
		c.resync = true
	}
	c.mu.Unlock()
	c.sendPresence()
	c.sendDigests()
	now := time.Now()
	c.presenceMu.Lock()
	for node, at := range c.heard {
		if now.Sub(at) > c.ttl {
			delete(c.heard, node)
		}
	}
	c.presenceMu.Unlock()
	if c.h.presence.expire(now) {
		c.h.presenceChanged()
	}
}

// flush writes what is outstanding, for at most about one slice of time. It
// runs on one goroutine at a time.
func (c *cluster) flush() {
	slice := time.Now().Add(max(c.ttl/12, time.Millisecond))
	c.mu.Lock()
	queue := c.queue
	c.queue = nil
	presence := c.presence
	c.presence = false
	docs := c.docs
	c.docs = map[string]bool{}
	var dirty []entryID
	// Publishing works unless it last failed, whatever the store or the
	// subscription do.
	if c.pubErr == nil {
		for id := range c.dirty {
			dirty = append(dirty, id)
			delete(c.dirty, id)
		}
	}
	c.mu.Unlock()

	again := false
	if presence && !c.yield(0, slice) {
		c.sendPresence()
	}
	for i, id := range dirty {
		if c.yield(i, slice) {
			c.mu.Lock()
			for _, rest := range dirty[i:] {
				c.dirty[rest] = true
			}
			c.mu.Unlock()
			again = true
			break
		}
		c.sendEntry(id)
	}
	for i, item := range queue {
		if c.yield(i, slice) {
			c.mu.Lock()
			c.queue = append(queue[i:len(queue):len(queue)], c.queue...)
			c.mu.Unlock()
			again = true
			break
		}
		if err := c.send(item); err != nil {
			// Do not spend a timeout on each of the rest.
			c.mu.Lock()
			c.dropped += uint64(len(queue) - i)
			c.seq += uint64(len(queue) - i - 1)
			for _, rest := range queue[i:] {
				if rest.entry != nil {
					c.dirty[entryID{rest.entry.Kind, rest.entry.Key}] = true
				}
			}
			c.mu.Unlock()
			break
		}
	}
	n := 0
	for name := range docs {
		if c.yield(n, slice) {
			c.markDoc(name)
			again = true
			continue
		}
		c.sendChanges(name)
		n++
	}
	if again {
		c.signal()
	}
}

// send runs only on the goroutine that owns flushing. It returns the publish
// error: a store that refuses writes must not hold back delivery.
func (c *cluster) send(item outbound) error {
	c.mu.Lock()
	c.seq++
	item.env.Node, item.env.Seq = c.node, c.seq
	c.mu.Unlock()
	if item.entry != nil {
		ctx, cancel := c.context()
		err := c.b.Put(ctx, c.h.name, *item.entry)
		cancel()
		id := entryID{item.entry.Kind, item.entry.Key}
		c.mu.Lock()
		if err != nil {
			c.retry[id] = true
		} else {
			delete(c.retry, id)
		}
		c.mu.Unlock()
		c.setStored(err)
	}
	ctx, cancel := c.context()
	defer cancel()
	err := c.b.Publish(ctx, c.h.name, item.env)
	c.setPublished(err)
	return err
}

// direct publishes env at once from the flushing goroutine.
func (c *cluster) direct(env Envelope, entry *Entry) error {
	return c.send(outbound{env: env, entry: entry})
}

// sendEntry writes and publishes the current local value of one entry.
func (c *cluster) sendEntry(id entryID) {
	var entry Entry
	env := Envelope{Key: id.key}
	switch id.kind {
	case EntryLatch:
		c.h.latchedMu.RLock()
		entry = Entry{Kind: EntryLatch, Key: id.key, Value: c.h.latched[id.key], Version: c.h.latchVersions[id.key]}
		c.h.latchedMu.RUnlock()
		env.Kind, env.Latched = EnvelopeBroadcast, true
	case EntryState:
		c.h.stateMu.RLock()
		shared := c.h.stateShared[id.key]
		c.h.stateMu.RUnlock()
		entry = Entry{Kind: EntryState, Key: id.key, Value: shared.raw, Version: shared.version}
		env.Kind = EnvelopeState
	}
	if entry.Value == nil {
		return
	}
	env.Data, env.Version = entry.Value, entry.Version
	if c.direct(env, &entry) != nil {
		c.mu.Lock()
		c.dirty[id] = true
		c.mu.Unlock()
	}
}

func (c *cluster) sendPresence() {
	members := c.h.presence.local()
	ctx, cancel := c.context()
	err := c.b.PutPresence(ctx, c.h.name, c.node, members, c.ttl)
	cancel()
	c.setStored(err)
	_ = c.direct(Envelope{Kind: EnvelopePresence, Members: members}, nil)
}

// leave flushes and drops this node's presence, all within one Timeout.
func (c *cluster) leave() {
	end := time.Now().Add(c.timeout)
	c.deadline = time.Now().Add(c.timeout / 2) // leaves time to say goodbye
	c.flush()
	c.deadline = end
	ctx, cancel := c.context()
	defer cancel()
	if c.b.DeletePresence(ctx, c.h.name, c.node) == nil {
		_ = c.direct(Envelope{Kind: EnvelopePresence}, nil)
	}
	if c.sub != nil {
		_ = c.sub.Close()
	}
}

func (c *cluster) stop() {
	c.stopOnce.Do(func() { close(c.stopping) })
	<-c.done
}

// reconcile reloads everything the backplane stores, rewrites this node's
// entries that the store lacks, and asks the other nodes for CRDT changes.
func (c *cluster) reconcile() {
	c.reconciled = time.Now()
	ctx, cancel := c.context()
	defer cancel()
	entries, err := c.b.Entries(ctx, c.h.name)
	if err != nil {
		c.setRead(err)
		return
	}
	stored := make(map[entryID]Version, len(entries))
	for _, e := range entries {
		stored[entryID{e.Kind, e.Key}] = e.Version
		c.apply(e)
	}
	c.promoteDefaults(stored)
	c.h.latchedMu.RLock()
	var missing []entryID
	for topic, v := range c.h.latchVersions {
		if v.Newer(stored[entryID{EntryLatch, topic}]) {
			missing = append(missing, entryID{EntryLatch, topic})
		}
	}
	c.h.latchedMu.RUnlock()
	c.h.stateMu.RLock()
	for key, shared := range c.h.stateShared {
		if shared.version.Newer(stored[entryID{EntryState, key}]) {
			missing = append(missing, entryID{EntryState, key})
		}
	}
	c.h.stateMu.RUnlock()

	started := time.Now()
	nodes, err := c.b.Presence(ctx, c.h.name)
	c.setRead(err)
	if err != nil {
		return
	}
	now := time.Now()
	changed := false
	c.presenceMu.Lock()
	for _, n := range nodes {
		// A node that spoke during the read may have left since.
		if n.Node != c.node && c.heard[n.Node].Before(started) && c.h.presence.setRemote(n.Node, n.Members, now.Add(n.TTL)) {
			changed = true
		}
	}
	c.presenceMu.Unlock()
	if changed {
		c.h.presenceChanged()
	}

	c.mu.Lock()
	for _, id := range missing {
		c.dirty[id] = true
	}
	c.presence = true
	c.mu.Unlock()
	c.sendDigests()
	c.signal()
}

// apply takes a latched message or state value from another node if it is
// newer than the local one, and delivers a newer latched message.
func (c *cluster) apply(e Entry) bool {
	changed := c.applyEntry(e)
	if changed && e.Kind == EntryState {
		c.h.stateChanged(e.Key)
	}
	return changed
}

func (c *cluster) applyEntry(e Entry) bool {
	c.observeStamp(e.Version)
	c.applyMu.Lock()
	defer c.applyMu.Unlock()
	switch e.Kind {
	case EntryLatch:
		c.h.latchedMu.Lock()
		newer := e.Version.Newer(c.h.latchVersions[e.Key])
		if newer {
			c.h.latched[e.Key] = e.Value
			c.h.latchVersions[e.Key] = e.Version
		}
		c.h.latchedMu.Unlock()
		if newer {
			c.deliver(e.Value, false, nil)
		}
		return newer
	case EntryState:
		var value any
		if json.Unmarshal(e.Value, &value) != nil {
			return false
		}
		c.h.stateMu.Lock()
		defer c.h.stateMu.Unlock()
		if !e.Version.Newer(c.h.stateShared[e.Key].version) {
			return false
		}
		c.h.state[e.Key] = value
		c.h.stateShared[e.Key] = sharedValue{raw: e.Value, version: e.Version}
		return true
	}
	return false
}

func (c *cluster) deliver(payload []byte, binary bool, predicate func(*Client) bool) {
	h := c.h
	sent, dropped := h.fanout(payload, binary, predicate)
	h.observeConcurrent(func(o Observer) { o.Broadcast(h, sent, dropped) })
}

// Wants reports whether this node handles env's payload. A backplane that
// keeps large payloads apart need not fetch the others.
func (c *cluster) Wants(env Envelope) bool {
	return env.Node != c.node && (env.To == "" || env.To == c.node)
}

// Deliver implements Sink.
func (c *cluster) Deliver(env Envelope) {
	if c.isStopping() {
		return
	}
	// Filters, document hooks and authorizers run below, on the backplane's
	// goroutine. A panic there must not end the process, on every node at once.
	defer func() {
		if v := recover(); v != nil {
			log.Printf("[hub/%s] panic handling a message from node %s: %v\n%s", c.h.name, env.Node, v, debug.Stack())
		}
	}()
	if env.Node == c.node || env.Node == "" {
		return
	}
	c.mu.Lock()
	last, known := c.seen[env.Node]
	if known && env.Seq <= last {
		c.mu.Unlock()
		return
	}
	c.seen[env.Node] = env.Seq
	gap := known && env.Seq > last+1
	c.resync = c.resync || gap
	c.mu.Unlock()
	if gap {
		c.signal()
	}
	if env.To != "" && env.To != c.node {
		return
	}
	switch env.Kind {
	case EnvelopeBroadcast:
		if env.Latched {
			c.apply(Entry{Kind: EntryLatch, Key: env.Key, Value: env.Data, Version: env.Version})
		} else {
			c.deliver(env.Data, false, nil)
		}
	case EnvelopeBinary:
		if len(env.Data) > 0 {
			c.deliver(env.Data, true, nil)
		}
	case EnvelopeFilter:
		if predicate := c.h.filterPredicate(env.Filter, env.Args); predicate != nil {
			c.deliver(env.Data, false, predicate)
		} else {
			log.Printf("[hub/%s] filter %q is not registered on this node", c.h.name, env.Filter)
		}
	case EnvelopeSend:
		c.h.sendLocal(env.Key, env.Data)
	case EnvelopeState:
		c.apply(Entry{Kind: EntryState, Key: env.Key, Value: env.Data, Version: env.Version})
	case EnvelopePresence:
		c.presenceMu.Lock()
		c.heard[env.Node] = time.Now()
		changed := c.h.presence.setRemote(env.Node, env.Members, time.Now().Add(c.ttl))
		c.presenceMu.Unlock()
		if changed {
			c.h.presenceChanged()
		}
	case EnvelopeChanges, EnvelopeSync:
		c.receiveSync(env)
	}
}

// Status implements Sink.
func (c *cluster) Status(up bool, err error) { c.setSubscribed(up, err) }

func (c *cluster) setSubscribed(up bool, err error) {
	c.mu.Lock()
	if up && !c.subUp {
		c.resync = true
	}
	c.subUp, c.subErr = up, err
	c.mu.Unlock()
	c.report()
	c.signal()
}

func (c *cluster) setPublished(err error) {
	c.mu.Lock()
	recovered := err == nil && c.pubErr != nil
	c.pubErr = err
	if recovered {
		c.resync = true
	}
	c.mu.Unlock()
	c.report()
	if recovered {
		c.signal()
	}
}

func (c *cluster) setStored(err error) {
	c.mu.Lock()
	recovered := err == nil && c.storeErr != nil
	c.storeErr = err
	if recovered {
		for id := range c.retry {
			c.dirty[id] = true
			delete(c.retry, id)
		}
	}
	c.mu.Unlock()
	c.report()
	if recovered {
		c.signal()
	}
}

func (c *cluster) setRead(err error) {
	c.mu.Lock()
	c.readErr = err
	c.mu.Unlock()
	c.report()
}

func (c *cluster) statusLocked() BackplaneStatus {
	s := BackplaneStatus{Dropped: c.dropped}
	for _, err := range []error{c.subErr, c.pubErr, c.storeErr, c.readErr} {
		if err != nil {
			s.Err = err
			break
		}
	}
	if !c.subUp && s.Err == nil {
		s.Err = ErrBackplaneUnavailable
	}
	s.Degraded = s.Err != nil
	return s
}

func (c *cluster) report() {
	c.mu.Lock()
	status := c.statusLocked()
	changed := status.Degraded != c.degraded
	c.degraded = status.Degraded
	c.mu.Unlock()
	if !changed {
		return
	}
	if status.Degraded {
		log.Printf("[hub/%s] backplane degraded; local delivery continues: %v", c.h.name, status.Err)
	} else {
		log.Printf("[hub/%s] backplane recovered", c.h.name)
	}
	c.h.observeConcurrent(func(o Observer) {
		if b, ok := o.(BackplaneObserver); ok {
			b.BackplaneChanged(c.h, status)
		}
	})
}

// relayFor returns the relay state of a registered document, creating it with
// the document's history already marked as sent.
func (c *cluster) relayFor(name string, prime bool) *relayState {
	binding := c.h.syncBinding(name)
	if binding == nil {
		return nil
	}
	c.mu.Lock()
	r := c.relay[name]
	c.mu.Unlock()
	if r != nil && r.doc == binding.doc {
		return r
	}
	r = &relayState{doc: binding.doc, changes: crdtsync.NewState(), digest: crdtsync.NewState()}
	r.floor, _ = binding.doc.HistoryCursor()
	if prime {
		// The digest exchange covers existing history; do not relay all of it
		// with the first change.
		c.generate(name, r, r.changes, nil)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if current := c.relay[name]; current != nil && current.doc == binding.doc {
		return current
	}
	// UnsyncDoc may have run meanwhile; keeping the state would keep the doc.
	if c.h.syncBinding(name) != binding {
		return nil
	}
	c.relay[name] = r
	return r
}

// trim replaces relay state that still holds hashes of compacted history.
func (c *cluster) trim(name string, r *relayState) {
	if floor, _ := r.doc.HistoryCursor(); floor <= r.floor+compactionSlack {
		return
	}
	c.mu.Lock()
	if c.relay[name] == r {
		delete(c.relay, name)
	}
	c.mu.Unlock()
	c.relayFor(name, true)
}

func (c *cluster) forgetDoc(name string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.relay, name)
	delete(c.docs, name)
	delete(c.refused, name)
}

// generate returns the next sync message for state without the changes that
// cannot leave this node. A change above maxChange is encoded once per relay
// state: it and its dependents are then marked as sent in every state before
// use. peer is the message being answered. A node that already holds every
// oversized change, because its document was replaced, still gets what depends
// on them. Its Bloom filter can claim so wrongly; it then asks for the change.
func (c *cluster) generate(name string, r *relayState, state *crdtsync.State, peer *crdtsync.Message) (crdtsync.Message, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	peerHasAll := peer != nil && len(r.oversized) > 0
	for _, hash := range r.oversized {
		peerHasAll = peerHasAll && peer.Bloom.MaybeContains(hash) && !slices.Contains(peer.Need, hash)
	}
	if !peerHasAll {
		for hash := range r.held {
			state.MarkSent(hash)
		}
	}
	msg, ok := r.doc.GenerateSyncMessage(state)
	if !ok {
		return crdtsync.Message{}, false
	}
	message, err := crdtsync.DecodeMessage(msg)
	if err != nil {
		return crdtsync.Message{}, false
	}
	send := message.Changes[:0]
	for _, chunk := range message.Changes {
		big := len(chunk) > maxChange
		if !big && len(r.oversized) == 0 {
			send = append(send, chunk)
			continue
		}
		change, err := crdt.DecodeChangeChunk(chunk)
		if err != nil {
			continue
		}
		hash, dependent := [32]byte(change.Hash), false
		for _, dep := range change.Deps {
			dependent = dependent || r.held[[32]byte(dep)]
		}
		if big && !r.held[hash] {
			r.oversized = append(r.oversized, hash)
			c.refuse(name)
		}
		if big || dependent {
			if r.held == nil {
				r.held = map[[32]byte]bool{}
			}
			r.held[hash] = true
		}
		if !big && (!dependent || peerHasAll) {
			send = append(send, chunk)
		}
	}
	message.Changes = send
	return message, true
}

// refuse counts a change that is too large to publish.
func (c *cluster) refuse(name string) {
	c.mu.Lock()
	first := !c.refused[name]
	c.refused[name] = true
	c.dropped++
	c.mu.Unlock()
	if first {
		log.Printf("[hub/%s] doc %q has a change over %d MiB; it and the changes that depend on it stay on this node", c.h.name, name, maxChange>>20)
	}
}

// publishSync queues a sync message, in parts when its changes are large. Only
// the last part carries heads and asks for an answer. Changes stay in history
// order, so each part's dependencies arrive first.
func (c *cluster) publishSync(env Envelope, message crdtsync.Message) {
	var parts [][][]byte
	var part [][]byte
	size := 0
	for _, change := range message.Changes {
		if size+len(change) > syncPart && len(part) > 0 {
			parts, part, size = append(parts, part), nil, 0
		}
		part, size = append(part, change), size+len(change)
	}
	for _, changes := range parts {
		data, err := crdtsync.EncodeMessage(crdtsync.Message{Version: message.Version, Changes: changes})
		if err != nil {
			return
		}
		next := env
		next.Data, next.More = data, true
		c.publish(next, nil)
	}
	message.Changes = part
	data, err := crdtsync.EncodeMessage(message)
	if err != nil {
		return
	}
	env.Data = data
	c.publish(env, nil)
}

func (c *cluster) sendChanges(name string) {
	r := c.relayFor(name, false)
	if r == nil {
		return
	}
	decoded, ok := c.generate(name, r, r.changes, nil)
	if !ok || len(decoded.Changes) == 0 {
		return
	}
	// A lost publish is repaired by the next digest.
	c.publishSync(Envelope{Kind: EnvelopeChanges, Key: name}, decoded)
	c.trim(name, r)
}

// sendDigest publishes the document's heads and Bloom filter without changes.
// Nodes that hold other changes, or lack some of these, answer.
func (c *cluster) sendDigest(name string) error {
	r := c.relayFor(name, true)
	if r == nil {
		return nil
	}
	defer c.trim(name, r)
	r.digest.Initialized = false // always describe the current heads
	decoded, ok := c.generate(name, r, r.digest, nil)
	if !ok {
		return nil
	}
	decoded.Changes = nil
	msg, err := crdtsync.EncodeMessage(decoded)
	if err != nil {
		return nil
	}
	return c.direct(Envelope{Kind: EnvelopeSync, Key: name, Data: msg}, nil)
}

// receiveSync merges another node's sync message and answers it when either
// side still lacks changes. The origin node authorized the changes, so the
// hub's binary authorizers do not run again.
func (c *cluster) receiveSync(env Envelope) {
	r := c.relayFor(env.Key, false)
	if r == nil {
		return
	}
	message, err := crdtsync.DecodeMessage(env.Data)
	if err != nil {
		return
	}
	// Mark before merging so the merge's change hook does not echo them.
	for _, chunk := range message.Changes {
		if change, err := crdt.DecodeChangeChunk(chunk); err == nil {
			r.changes.MarkKnown([32]byte(change.Hash))
		}
	}
	state := crdtsync.NewState()
	if err := r.doc.ReceiveSyncMessage(state, env.Data); err != nil {
		log.Printf("[hub/%s] rejected CRDT changes for doc %q from another node: %v", c.h.name, env.Key, err)
		return
	}
	if env.More || env.Hops >= clusterMaxHops {
		return
	}
	lacking := len(state.Needed()) > 0
	if env.Kind == EnvelopeChanges && !lacking {
		return
	}
	decoded, ok := c.generate(env.Key, r, state, &message)
	if !ok || (len(decoded.Changes) == 0 && !lacking) {
		return
	}
	c.publishSync(Envelope{Kind: EnvelopeSync, Key: env.Key, To: env.Node, Hops: env.Hops + 1}, decoded)
}
