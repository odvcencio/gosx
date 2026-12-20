package crdt

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	stdsync "sync"
	"sync/atomic"
	"time"

	enc "m31labs.dev/gosx/crdt/encoding"
	crdtsync "m31labs.dev/gosx/crdt/sync"
)

type objectKind string

const (
	objectKindMap  objectKind = "map"
	objectKindList objectKind = "list"
	objectKindText objectKind = "text"
)

type mapEntry struct {
	Value   Value `json:"value"`
	ID      OpID  `json:"id"`
	Deleted bool  `json:"deleted,omitempty"`
}

type listElem struct {
	ID           OpID   `json:"id"`
	After        string `json:"after,omitempty"`
	Value        Value  `json:"value"`
	Deleted      bool   `json:"deleted,omitempty"`
	VisibilityID OpID   `json:"visibilityId,omitempty"`
}

type object struct {
	Kind objectKind
	Map  map[string]mapEntry
	// seq indexes the elements of a list or text object in document order.
	// Map objects leave it nil.
	seq *seq
}

// objectJSON is the wire shape of an object. The element index is rebuilt from
// the ordered element list on decode.
type objectJSON struct {
	Kind objectKind          `json:"kind"`
	Map  map[string]mapEntry `json:"map,omitempty"`
	List []listElem          `json:"list,omitempty"`
}

func (o object) MarshalJSON() ([]byte, error) {
	out := objectJSON{Kind: o.Kind, Map: o.Map}
	if o.seq != nil && o.seq.length() > 0 {
		out.List = o.seq.elems()
	}
	return marshalJSON(out)
}

func (o *object) UnmarshalJSON(data []byte) error {
	var decoded objectJSON
	if err := unmarshalJSON(data, &decoded); err != nil {
		return err
	}
	o.Kind = decoded.Kind
	o.Map = decoded.Map
	if decoded.Kind == objectKindList || decoded.Kind == objectKindText {
		o.seq = newSeq()
		o.seq.reset(decoded.List)
		normalizeSeqOrder(o.seq)
	} else {
		o.seq = nil
	}
	return nil
}

type snapshot struct {
	ActorID string           `json:"actorId"`
	Seq     uint64           `json:"seq"`
	MaxOp   uint64           `json:"maxOp"`
	Deps    []ChangeHash     `json:"deps"`
	Objects map[ObjID]object `json:"objects"`
	Changes []Change         `json:"changes"`
}

// ErrCursorExpired indicates that a peer's absolute history cursor predates
// the retained log and therefore cannot be repaired by replaying changes.
var ErrCursorExpired = errors.New("crdt: history cursor expired")

// defaultMaxCompactedTombstones bounds the FIFO window of compacted change
// hashes retained in changeIndex to recognize duplicate remote changes.
const defaultMaxCompactedTombstones = 4096

type Doc struct {
	mu                      stdsync.RWMutex
	actorID                 ActorID
	objects                 map[ObjID]*object
	changes                 []Change
	changeChunks            [][]byte   // Encoded immutable history chunks, aligned with changes.
	changeHashes            [][32]byte // Cached immutable hashes, aligned with changes.
	syncHistory             *crdtsync.HistoryCache
	changeIndex             map[string]Change
	compactedTombstones     map[string]struct{}
	compactedTombstoneOrder []string
	deps                    []ChangeHash
	seq                     uint64
	minRetainedSeq          uint64 // Absolute history position of changes[0].
	maxOp                   uint64
	// pending and pendingPatches hold the journal of the edit in progress.
	// Commit empties both. A caller that never commits therefore holds every
	// operation and every patch it ever made, and each slice copies itself
	// whole every time it doubles.
	//
	// One Op is 296 bytes and one Patch is 216, so 200000 uncommitted
	// keystrokes reach about 100 MB. Commit often: every replicated caller
	// already does, because a change only replicates once it is committed.
	// BenchmarkTextTypeChar shows the uncommitted cost and
	// BenchmarkTextTypeCharCommitted shows the committed cost.
	pending        []Op
	pendingPatches []Patch
	changeHooks    []changeHook
	nextHookID     uint64
}

type changeHook struct {
	id uint64
	fn func([]Patch)
}

var fallbackActorSeq atomic.Uint64

// NewDoc creates a document with a fresh actor id. If the platform random
// source is unavailable, it falls back to a process-local hash; callers that
// need to reject that case should use NewDocChecked.
func NewDoc() *Doc {
	doc, err := NewDocChecked()
	if err != nil {
		return newDocWithActor(fallbackActorID())
	}
	return doc
}

// NewDocChecked creates a document with a fresh actor id and reports random
// source failures.
func NewDocChecked() (*Doc, error) {
	actor, err := NewActorID()
	if err != nil {
		return nil, err
	}
	return newDocWithActor(actor), nil
}

func fallbackActorID() ActorID {
	seed := fmt.Sprintf("%d:%d:%d", time.Now().UnixNano(), os.Getpid(), fallbackActorSeq.Add(1))
	if hostname, err := os.Hostname(); err == nil && hostname != "" {
		seed += ":" + hostname
	}
	sum := sha256.Sum256([]byte(seed))
	var actor ActorID
	copy(actor[:], sum[:16])
	return actor
}

func newDocWithActor(actor ActorID) *Doc {
	return &Doc{
		actorID:     actor,
		objects:     map[ObjID]*object{Root: newMapObject()},
		changeIndex: make(map[string]Change),
	}
}

// Load restores a document from a saved snapshot. It accepts the compact binary
// form that Save writes and the older JSON form.
func Load(data []byte) (*Doc, error) {
	body, err := enc.DecodeDocument(data)
	if err != nil {
		return nil, err
	}
	if len(body) > 0 && body[0] == snapshotVersion2 {
		return decodeSnapshotV2(body)
	}
	var snap snapshot
	if err := unmarshalJSON(body, &snap); err != nil {
		return nil, fmt.Errorf("decode document snapshot: %w", err)
	}

	actor, err := ParseActorID(snap.ActorID)
	if err != nil {
		return nil, err
	}

	doc := newDocWithActor(actor)
	doc.seq = snap.Seq
	doc.maxOp = snap.MaxOp
	doc.deps = append([]ChangeHash(nil), snap.Deps...)
	doc.objects = make(map[ObjID]*object, len(snap.Objects))
	for id, value := range snap.Objects {
		obj := value
		if obj.Kind == objectKindMap && obj.Map == nil {
			obj.Map = make(map[string]mapEntry)
		}
		if (obj.Kind == objectKindList || obj.Kind == objectKindText) && obj.seq == nil {
			obj.seq = newSeq()
		}
		doc.objects[id] = &obj
	}
	doc.changes = append([]Change(nil), snap.Changes...)
	for i, change := range doc.changes {
		chunk, hash, err := EncodeChangeChunk(change)
		if err != nil {
			return nil, err
		}
		if change.Hash == (ChangeHash{}) {
			change.Hash = hash
			doc.changes[i] = change
		}
		doc.changeChunks = append(doc.changeChunks, chunk)
		doc.changeHashes = append(doc.changeHashes, [32]byte(change.Hash))
		doc.changeIndex[change.Hash.String()] = change
	}
	if _, ok := doc.objects[Root]; !ok {
		doc.objects[Root] = newMapObject()
	}
	return doc, nil
}

// Save flushes pending operations and encodes one consistent snapshot under
// the same lock, then fires change hooks. Hooks therefore cannot leave
// snapshot values with no corresponding change history.
func (d *Doc) Save() ([]byte, error) {
	d.mu.Lock()
	hooks, patches, _, err := d.commitPendingLocked("", "")
	if err != nil {
		d.mu.Unlock()
		return nil, err
	}
	data := enc.EncodeDocument(d.encodeSnapshotV2())
	d.mu.Unlock()
	fireHooks(hooks, patches)
	return data, nil
}

// saveLegacyJSON writes the older JSON snapshot. Load still reads that form, so
// this exists to prove the compatibility path stays working.
func (d *Doc) saveLegacyJSON() ([]byte, error) {
	d.mu.Lock()
	hooks, patches, _, err := d.commitPendingLocked("", "")
	if err != nil {
		d.mu.Unlock()
		return nil, err
	}

	snap := snapshot{
		ActorID: d.actorID.String(),
		Seq:     d.seq,
		MaxOp:   d.maxOp,
		Deps:    append([]ChangeHash(nil), d.deps...),
		Objects: make(map[ObjID]object, len(d.objects)),
		Changes: append([]Change(nil), d.changes...),
	}
	for id, obj := range d.objects {
		snap.Objects[id] = *cloneObject(obj)
	}
	body, err := marshalJSON(snap)
	d.mu.Unlock()
	if err != nil {
		return nil, fmt.Errorf("encode document snapshot: %w", err)
	}
	fireHooks(hooks, patches)
	return enc.EncodeDocument(body), nil
}

// CompactHistory retains at most maxEntries of the newest committed history
// entries. It does not change the document state. The returned count is the
// number of entries removed; negative limits are treated as zero.
//
// History cursors are absolute positions. After compaction, a cursor smaller
// than the first value returned by HistoryCursor predates the retained log.
func (d *Doc) CompactHistory(maxEntries int) int {
	d.mu.Lock()
	defer d.mu.Unlock()
	if maxEntries < 0 {
		maxEntries = 0
	}
	if len(d.changes) <= maxEntries {
		return 0
	}
	removed := len(d.changes) - maxEntries
	for _, change := range d.changes[:removed] {
		// Keep only a bounded FIFO window of hash tombstones so duplicate remote
		// changes remain recognized without retaining their operations/deps or
		// growing the index with the document's lifetime history.
		key := change.Hash.String()
		if d.compactedTombstones == nil {
			d.compactedTombstones = make(map[string]struct{})
		}
		if _, exists := d.compactedTombstones[key]; !exists {
			d.compactedTombstones[key] = struct{}{}
			d.compactedTombstoneOrder = append(d.compactedTombstoneOrder, key)
			d.changeIndex[key] = Change{Hash: change.Hash}
		}
	}
	for len(d.compactedTombstoneOrder) > defaultMaxCompactedTombstones {
		oldest := d.compactedTombstoneOrder[0]
		d.compactedTombstoneOrder[0] = ""
		d.compactedTombstoneOrder = d.compactedTombstoneOrder[1:]
		delete(d.compactedTombstones, oldest)
		delete(d.changeIndex, oldest)
	}
	d.changes = append([]Change(nil), d.changes[removed:]...)
	if len(d.changeChunks) == len(d.changes)+removed {
		d.changeChunks = append([][]byte(nil), d.changeChunks[removed:]...)
	} else {
		d.changeChunks = nil
	}
	if len(d.changeHashes) == len(d.changes)+removed {
		d.changeHashes = append([][32]byte(nil), d.changeHashes[removed:]...)
	} else {
		d.changeHashes = nil
	}
	d.minRetainedSeq += uint64(removed)
	// Peer delta caches are scoped to an immutable history identity. Resetting
	// this cache ensures each fresh cursor replays the remaining history.
	d.syncHistory = nil
	return removed
}

// HistoryCursor reports the first retained history position and the current
// end position. A cursor below minRetainedSeq predates CompactHistory.
func (d *Doc) HistoryCursor() (minRetainedSeq, cursor uint64) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	minRetainedSeq = d.minRetainedSeq
	return minRetainedSeq, minRetainedSeq + uint64(len(d.changes))
}

// CheckHistoryCursor reports ErrCursorExpired when cursor is older than the
// first history position still available for delta replay.
func (d *Doc) CheckHistoryCursor(cursor uint64) error {
	d.mu.RLock()
	minRetained := d.minRetainedSeq
	d.mu.RUnlock()
	if crdtsync.CursorExpired(cursor, minRetained) {
		return fmt.Errorf("%w: cursor %d is before retained position %d", ErrCursorExpired, cursor, minRetained)
	}
	return nil
}

// SnapshotRepair returns a complete checkpoint only when cursor has expired.
// The stale-cursor check and checkpoint encoding are protected by the same
// lock, so a concurrent compaction cannot turn a valid cursor into a missed
// repair. Pending edits are committed just as they are by Save.
func (d *Doc) SnapshotRepair(cursor uint64) (checkpoint []byte, repair bool, err error) {
	d.mu.Lock()
	if !crdtsync.CursorExpired(cursor, d.minRetainedSeq) {
		d.mu.Unlock()
		return nil, false, nil
	}
	hooks, patches, _, err := d.commitPendingLocked("", "")
	if err != nil {
		d.mu.Unlock()
		return nil, true, err
	}
	checkpoint = enc.EncodeDocument(d.encodeSnapshotV2())
	d.mu.Unlock()
	fireHooks(hooks, patches)
	return checkpoint, true, nil
}

func (d *Doc) Put(obj ObjID, prop Prop, val Value) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	op := d.newLocalOpLocked("put", obj, prop, val)
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	return nil
}

func (d *Doc) Delete(obj ObjID, prop Prop) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	op := d.newLocalOpLocked("delete", obj, prop, NullValue())
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	return nil
}

func (d *Doc) Increment(obj ObjID, prop Prop, n int64) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	op := d.newLocalOpLocked("increment", obj, prop, CounterValue(n))
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	return nil
}

func (d *Doc) Get(obj ObjID, prop Prop) (Value, ObjID, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	target, err := d.objectLocked(obj)
	if err != nil {
		return Value{}, "", err
	}
	switch target.Kind {
	case objectKindMap:
		entry, ok := target.Map[string(prop)]
		if !ok || entry.Deleted {
			return Value{}, "", fmt.Errorf("prop %q not found on %s", prop, obj)
		}
		return entry.Value.Clone(), entry.Value.Obj, nil
	case objectKindList, objectKindText:
		index, err := strconv.Atoi(string(prop))
		if err != nil {
			return Value{}, "", fmt.Errorf("list prop %q is not an index", prop)
		}
		value, err := d.listValueLocked(target, index)
		if err != nil {
			return Value{}, "", err
		}
		return value.Clone(), value.Obj, nil
	default:
		return Value{}, "", fmt.Errorf("unknown object kind %q", target.Kind)
	}
}

// Lookup reads one property and reports presence with a boolean.
//
// Get formats an error that names the property and the object. That message
// costs four allocations, and every caller that only tests presence threw it
// away. An absent property is the normal answer for a presence test, so those
// four allocations were the common case, not the rare one.
//
// Use Get when the caller reports the failure to a person. Use Lookup when it
// does not.
//
// Lookup reports false for an unknown object, an absent or deleted map key, an
// out-of-range list index, and a list property that is not an index. Get keeps
// the four separate messages for those four causes.
func (d *Doc) Lookup(obj ObjID, prop Prop) (Value, ObjID, bool) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	target, ok := d.objects[obj]
	if !ok {
		return Value{}, "", false
	}
	switch target.Kind {
	case objectKindMap:
		return mapEntryValue(target, string(prop))
	case objectKindList, objectKindText:
		index, err := strconv.Atoi(string(prop))
		if err != nil {
			return Value{}, "", false
		}
		return seqElemValue(target, index)
	default:
		return Value{}, "", false
	}
}

// LookupKey is Lookup for a map object with the key held in a byte buffer.
//
// A reader that walks many keys built from one prefix, for example every field
// of every object in a scene, can reuse one buffer and pay no allocation for
// the key text. The Go compiler indexes a map with string(key) without copying
// the bytes, so the key never becomes a string.
//
// LookupKey reports false for an object that is not a map. A map is the only
// kind that has named keys, so a byte key means nothing on a list or a text.
func (d *Doc) LookupKey(obj ObjID, key []byte) (Value, ObjID, bool) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	target, ok := d.objects[obj]
	if !ok || target.Kind != objectKindMap {
		return Value{}, "", false
	}
	return mapEntryValue(target, string(key))
}

// LookupIndex reads one element of a list or a text object by position.
//
// Prop is a string, so a positional read through Get had to format the index
// and parse it back. LookupIndex skips both steps. It reports false for an
// unknown object, an object that is not list-like, and an index outside the
// visible range.
func (d *Doc) LookupIndex(list ObjID, index int) (Value, ObjID, bool) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	target, ok := d.objects[list]
	if !ok {
		return Value{}, "", false
	}
	if target.Kind != objectKindList && target.Kind != objectKindText {
		return Value{}, "", false
	}
	return seqElemValue(target, index)
}

// mapEntryValue reads one live map key. A deleted key reads as absent, which is
// the same rule Get applies.
func mapEntryValue(target *object, key string) (Value, ObjID, bool) {
	entry, ok := target.Map[key]
	if !ok || entry.Deleted {
		return Value{}, "", false
	}
	return entry.Value.Clone(), entry.Value.Obj, true
}

// seqElemValue reads one visible list or text element by position.
func seqElemValue(target *object, index int) (Value, ObjID, bool) {
	elem, ok := target.seq.visibleAt(index)
	if !ok {
		return Value{}, "", false
	}
	return elem.Value.Clone(), elem.Value.Obj, true
}

func (d *Doc) MakeMap(obj ObjID, prop Prop) (ObjID, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	child := d.newObjectIDLocked()
	op := d.newLocalOpLocked("put", obj, prop, MapValue(child))
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return "", err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	return child, nil
}

func (d *Doc) MakeList(obj ObjID, prop Prop) (ObjID, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	child := d.newObjectIDLocked()
	op := d.newLocalOpLocked("put", obj, prop, ListValue(child))
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return "", err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	return child, nil
}

func (d *Doc) MakeText(obj ObjID, prop Prop) (ObjID, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	child := d.newObjectIDLocked()
	op := d.newLocalOpLocked("put", obj, prop, TextValue(child))
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return "", err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	return child, nil
}

func (d *Doc) InsertAt(list ObjID, index uint64, val Value) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	target, err := d.objectLocked(list)
	if err != nil {
		return err
	}
	if target.Kind != objectKindList && target.Kind != objectKindText {
		return fmt.Errorf("%s is not a list-like object", list)
	}
	after, err := d.afterIDLocked(target, int(index))
	if err != nil {
		return err
	}
	op := d.newLocalOpLocked("insert", list, Prop(strconv.FormatUint(index, 10)), val)
	op.After = after
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	return nil
}

func (d *Doc) DeleteAt(list ObjID, index uint64) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	target, err := d.objectLocked(list)
	if err != nil {
		return err
	}
	if target.Kind != objectKindList && target.Kind != objectKindText {
		return fmt.Errorf("%s is not a list-like object", list)
	}
	elemID, ok := target.seq.visibleIDAt(int(index))
	if !ok {
		return fmt.Errorf("list index %d out of range (length %d)", index, target.seq.visibleLength())
	}
	op := d.newLocalOpLocked("delete", list, Prop(elemID.String()), NullValue())
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	return nil
}

// ElementIDAt returns the stable CRDT element identity at a visible index.
func (d *Doc) ElementIDAt(list ObjID, index uint64) (OpID, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	target, err := d.objectLocked(list)
	if err != nil {
		return OpID{}, err
	}
	if target.Kind != objectKindList && target.Kind != objectKindText {
		return OpID{}, fmt.Errorf("%s is not a list-like object", list)
	}
	elemID, ok := target.seq.visibleIDAt(int(index))
	if !ok {
		return OpID{}, fmt.Errorf("list index %d out of range (length %d)", index, target.seq.visibleLength())
	}
	return elemID, nil
}

// DeleteByElemID tombstones a stable list/text element. Repeating the delete
// is safe and does not depend on the element's current visible index.
func (d *Doc) DeleteByElemID(list ObjID, elemID OpID) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.setElementVisibilityLocked(list, elemID, true)
}

// ReviveElem makes a tombstoned list/text element visible again using a
// causally ordered operation. It is used by actor-scoped undo so another
// actor's neighboring edits do not need to be rewritten.
func (d *Doc) ReviveElem(list ObjID, elemID OpID) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.setElementVisibilityLocked(list, elemID, false)
}

// SpliceText applies one index-based text edit as element-level CRDT
// operations and returns the stable identities affected by the edit.
func (d *Doc) SpliceText(text ObjID, index, deleteCount uint64, insert string) (inserted, deleted []OpID, err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	target, err := d.objectLocked(text)
	if err != nil {
		return nil, nil, err
	}
	if target.Kind != objectKindText {
		return nil, nil, fmt.Errorf("%s is not a text object", text)
	}
	visibleLen := uint64(target.seq.visibleLength())
	if index > visibleLen || deleteCount > visibleLen-index {
		return nil, nil, fmt.Errorf("text splice [%d,%d) out of range (length %d)", index, index+deleteCount, visibleLen)
	}
	after := ""
	if index > 0 {
		previous, ok := target.seq.visibleIDAt(int(index) - 1)
		if !ok {
			return nil, nil, fmt.Errorf("text splice cursor %d not found", index-1)
		}
		after = previous.String()
	}
	if deleteCount > 0 {
		deleted = make([]OpID, 0, deleteCount)
		if err := target.seq.collectVisibleRange(int(index), int(deleteCount), &deleted); err != nil {
			return nil, nil, err
		}
	}
	insertRunes := []rune(insert)
	if len(deleted) == 0 && len(insertRunes) == 0 {
		return nil, nil, nil
	}
	op := d.newLocalRunOpLocked("splice", text, len(insertRunes))
	op.After = after
	op.Run = insert
	op.DeleteRuns = compressOpIDRuns(deleted)
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return nil, nil, err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	for i := range insertRunes {
		inserted = append(inserted, OpID{Counter: op.ID.Counter + uint64(i), Actor: op.ID.Actor})
	}
	return inserted, deleted, nil
}

func (d *Doc) setElementVisibilityLocked(list ObjID, elemID OpID, deleted bool) error {
	target, err := d.objectLocked(list)
	if err != nil {
		return err
	}
	if target.Kind != objectKindList && target.Kind != objectKindText {
		return fmt.Errorf("%s is not a list-like object", list)
	}
	if !target.seq.contains(elemID) {
		return fmt.Errorf("element %s not found on %s", elemID.String(), list)
	}
	action := "revive"
	if deleted {
		action = "delete"
	}
	op := d.newLocalOpLocked(action, list, Prop(elemID.String()), NullValue())
	patch, err := d.applyOpLocked(op)
	if err != nil {
		return err
	}
	d.pending = append(d.pending, op)
	if patch.Action != "" {
		d.pendingPatches = append(d.pendingPatches, patch)
	}
	return nil
}

func (d *Doc) TextToString(text ObjID) (string, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	target, err := d.objectLocked(text)
	if err != nil {
		return "", err
	}
	if target.Kind != objectKindText && target.Kind != objectKindList {
		return "", fmt.Errorf("%s is not a text or list object", text)
	}
	return target.seq.visibleText(), nil
}

func (d *Doc) ListLen(list ObjID) (int, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	target, err := d.objectLocked(list)
	if err != nil {
		return 0, err
	}
	if target.Kind != objectKindList && target.Kind != objectKindText {
		return 0, fmt.Errorf("%s is not a list-like object", list)
	}
	return target.seq.visibleLength(), nil
}

func (d *Doc) Commit(msg string) (ChangeHash, error) {
	return d.CommitWithGroup(msg, "")
}

// CommitWithGroup records pending operations with a stable logical edit
// identity. Reusing changeGroupID across commits lets actor-scoped history
// treat a multi-change edit as one undo group without relying on list indexes.
// An empty ID receives a deterministic actor-and-sequence identity.
func (d *Doc) CommitWithGroup(msg, changeGroupID string) (ChangeHash, error) {
	hooks, patches, hash, err := d.commitPending(msg, changeGroupID)
	if err != nil {
		return ChangeHash{}, err
	}
	fireHooks(hooks, patches)
	return hash, nil
}

func (d *Doc) Merge(other *Doc) error {
	other.mu.RLock()
	changes := append([]Change(nil), other.changes...)
	other.mu.RUnlock()

	sort.Slice(changes, func(i, j int) bool {
		if changes[i].StartOp != changes[j].StartOp {
			return changes[i].StartOp < changes[j].StartOp
		}
		return changes[i].Hash.String() < changes[j].Hash.String()
	})

	var patches []Patch
	var hooks []changeHook

	d.mu.Lock()
	for _, change := range changes {
		if _, ok := d.changeIndex[change.Hash.String()]; ok {
			continue
		}
		applied, err := d.applyRemoteChangeLocked(change)
		if err != nil {
			d.mu.Unlock()
			return err
		}
		patches = append(patches, applied...)
	}
	hooks = append([]changeHook(nil), d.changeHooks...)
	d.mu.Unlock()

	fireHooks(hooks, patches)
	return nil
}

func (d *Doc) Fork() (*Doc, error) {
	saved, err := d.Save()
	if err != nil {
		return nil, err
	}
	forked, err := Load(saved)
	if err != nil {
		return nil, err
	}
	// A fork is a new writer: give it a fresh actor (and actor-local change
	// sequence) so two writable forks never mint identical operation IDs.
	// Load keeps the saved actor so resuming the original writer still works.
	actor, err := NewActorID()
	if err != nil {
		actor = fallbackActorID()
	}
	forked.actorID = actor
	forked.seq = 0
	return forked, nil
}

func (d *Doc) GenerateSyncMessage(state *crdtsync.State) ([]byte, bool) {
	msg, ok, _, _ := d.GenerateSyncMessageWithCursor(state)
	return msg, ok
}

// GenerateSyncMessageWithCursor is GenerateSyncMessage and also returns the
// absolute start and end cursors for the history used to generate the message.
// A peer cursor smaller than the start cursor predates compaction.
func (d *Doc) GenerateSyncMessageWithCursor(state *crdtsync.State) ([]byte, bool, uint64, uint64) {
	if state == nil {
		return nil, false, 0, 0
	}

	d.mu.Lock()
	// Older snapshots lack the encoded cache. Publish a complete set in one
	// step so an encoding error cannot leave a partly populated history.
	if len(d.changeChunks) != len(d.changes) || len(d.changeHashes) != len(d.changes) {
		chunks := make([][]byte, len(d.changes))
		hashes := make([][32]byte, len(d.changes))
		for i, change := range d.changes {
			chunk, hash, err := EncodeChangeChunk(change)
			if err != nil {
				minCursor := d.minRetainedSeq
				cursor := minCursor + uint64(i)
				d.mu.Unlock()
				return nil, false, minCursor, cursor
			}
			if change.Hash == (ChangeHash{}) {
				change.Hash = ChangeHash(hash)
				d.changes[i] = change
			}
			chunks[i], hashes[i] = chunk, [32]byte(change.Hash)
		}
		d.changeChunks, d.changeHashes = chunks, hashes
		d.syncHistory = nil
	}
	if d.syncHistory == nil {
		d.syncHistory = &crdtsync.HistoryCache{}
	}
	// The immutable prefix survives concurrent appends. Do not hold the
	// document lock during per-peer filtering, Bloom construction or encoding.
	history, hashes, chunks := d.syncHistory, d.changeHashes, d.changeChunks
	minCursor := d.minRetainedSeq
	cursor := minCursor + uint64(len(hashes))
	var heads [][32]byte
	if n := len(hashes); n > 0 && len(d.deps) == 1 && hashes[n-1] == [32]byte(d.deps[0]) {
		// The common linear head is already in the immutable prefix. Do
		// not copy it into a temporary that escapes through the encoder.
		heads = hashes[n-1 : n : n]
	} else if len(d.deps) > 0 {
		heads = make([][32]byte, len(d.deps))
		for i, dep := range d.deps {
			heads[i] = [32]byte(dep)
		}
	}
	d.mu.Unlock()
	msg, ok := history.EncodeDelta(state, heads, hashes, chunks)
	return msg, ok, minCursor, cursor
}

func (d *Doc) ReceiveSyncMessage(state *crdtsync.State, msg []byte) error {
	if state == nil {
		return fmt.Errorf("sync state required")
	}
	decoded, err := crdtsync.DecodeMessage(msg)
	if err != nil {
		return err
	}

	var patches []Patch
	var hooks []changeHook
	decodedChanges := make([]Change, 0, len(decoded.Changes))
	for _, chunk := range decoded.Changes {
		change, err := DecodeChangeChunk(chunk)
		if err != nil {
			return err
		}
		decodedChanges = append(decodedChanges, change)
	}

	d.mu.Lock()
	for _, change := range decodedChanges {
		if _, ok := d.changeIndex[change.Hash.String()]; ok {
			state.MarkKnown([32]byte(change.Hash))
			continue
		}
		if missing := d.missingDepsLocked(change); len(missing) > 0 {
			for _, dep := range missing {
				state.MarkNeed([32]byte(dep))
			}
			state.MarkNeed([32]byte(change.Hash))
			continue
		}
		applied, err := d.applyRemoteChangeLocked(change)
		if err != nil {
			d.mu.Unlock()
			return err
		}
		state.MarkKnown([32]byte(change.Hash))
		patches = append(patches, applied...)
	}
	for _, head := range decoded.Heads {
		if _, ok := d.changeIndex[ChangeHash(head).String()]; ok {
			state.MarkKnown(head)
			continue
		}
		state.MarkNeed(head)
	}
	for _, need := range decoded.Need {
		if _, ok := d.changeIndex[ChangeHash(need).String()]; ok {
			state.MarkPeerNeed(need)
		}
	}
	state.MarkPeerBloom(decoded.Bloom)
	hooks = append([]changeHook(nil), d.changeHooks...)
	d.mu.Unlock()

	fireHooks(hooks, patches)
	return nil
}

func (d *Doc) OnChange(fn func(patches []Patch)) {
	if fn == nil {
		return
	}
	d.mu.Lock()
	d.nextHookID++
	d.changeHooks = append(d.changeHooks, changeHook{id: d.nextHookID, fn: fn})
	d.mu.Unlock()
}

// OnChangeCancel registers fn and returns an idempotent unsubscribe function.
// A commit that already copied the hook list may still invoke fn.
func (d *Doc) OnChangeCancel(fn func(patches []Patch)) func() {
	if fn == nil {
		return func() {}
	}
	d.mu.Lock()
	d.nextHookID++
	id := d.nextHookID
	d.changeHooks = append(d.changeHooks, changeHook{id: id, fn: fn})
	d.mu.Unlock()
	var once stdsync.Once
	return func() {
		once.Do(func() {
			d.mu.Lock()
			for i, hook := range d.changeHooks {
				if hook.id == id {
					copy(d.changeHooks[i:], d.changeHooks[i+1:])
					last := len(d.changeHooks) - 1
					d.changeHooks[last] = changeHook{}
					d.changeHooks = d.changeHooks[:last]
					break
				}
			}
			d.mu.Unlock()
		})
	}
}

func (d *Doc) ActorID() ActorID {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.actorID
}

func (d *Doc) commitPending(msg, changeGroupID string) ([]changeHook, []Patch, ChangeHash, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.commitPendingLocked(msg, changeGroupID)
}

// commitPendingLocked is commitPending for a caller already holding d.mu.
func (d *Doc) commitPendingLocked(msg, changeGroupID string) ([]changeHook, []Patch, ChangeHash, error) {
	if len(d.pending) == 0 {
		return nil, nil, ChangeHash{}, nil
	}

	if changeGroupID == "" {
		changeGroupID = fmt.Sprintf("%s:%d", d.actorID.String(), d.seq+1)
	}
	change := Change{
		ActorID:       d.actorID.String(),
		Seq:           d.seq + 1,
		Deps:          append([]ChangeHash(nil), d.deps...),
		StartOp:       d.pending[0].ID.Counter,
		Time:          time.Now().UTC(),
		Message:       msg,
		ChangeGroupID: changeGroupID,
		Ops:           append([]Op(nil), d.pending...),
	}
	chunk, hash, err := EncodeChangeChunk(change)
	if err != nil {
		return nil, nil, ChangeHash{}, fmt.Errorf("encode change chunk: %w", err)
	}
	change.Hash = hash
	d.seq = change.Seq
	d.changes = append(d.changes, change)
	d.changeChunks = append(d.changeChunks, chunk)
	d.changeHashes = append(d.changeHashes, [32]byte(hash))
	d.changeIndex[hash.String()] = change
	d.deps = []ChangeHash{hash}

	patches := append([]Patch(nil), d.pendingPatches...)
	d.pending = nil
	d.pendingPatches = nil
	hooks := append([]changeHook{}, d.changeHooks...)
	return hooks, patches, hash, nil
}

func (d *Doc) applyRemoteChangeLocked(change Change) ([]Patch, error) {
	var encodedChunk []byte
	if change.Hash == (ChangeHash{}) {
		chunk, hash, err := EncodeChangeChunk(change)
		if err != nil {
			return nil, err
		}
		change.Hash = hash
		encodedChunk = chunk
	} else {
		chunk, _, err := EncodeChangeChunk(change)
		if err != nil {
			return nil, err
		}
		encodedChunk = chunk
	}

	// Stage the change: clone each pre-existing object before its first
	// mutation in this change, and roll every clone (plus any object the
	// change created, and the op clock) back if a later op fails. A rejected
	// change must leave the document exactly as it was, however often it is
	// retried.
	savedMaxOp := d.maxOp
	// Record only touched objects. A nil backup means this change
	// introduced the object, so rollback must remove it.
	backups := make(map[ObjID]*object)
	rollback := func() {
		for id, backup := range backups {
			if backup == nil {
				delete(d.objects, id)
			} else {
				d.objects[id] = backup
			}
		}
		d.maxOp = savedMaxOp
	}
	var patches []Patch
	for _, op := range change.Ops {
		if _, done := backups[op.Obj]; !done {
			if orig := d.objects[op.Obj]; orig != nil {
				backups[op.Obj] = cloneObject(orig)
			}
		}
		if op.Value.IsObject() && d.objects[op.Value.Obj] == nil {
			backups[op.Value.Obj] = nil
		}
		patch, err := d.applyOpLocked(op)
		if err != nil {
			rollback()
			return nil, err
		}
		if patch.Action != "" {
			patches = append(patches, patch)
		}
		maxCounter := op.ID.Counter
		if op.Action == "splice" {
			if runLength := uint64(len([]rune(op.Run))); runLength > 1 {
				maxCounter += runLength - 1
			}
		}
		if maxCounter > d.maxOp {
			d.maxOp = maxCounter
		}
	}
	d.changes = append(d.changes, change)
	d.changeChunks = append(d.changeChunks, encodedChunk)
	d.changeHashes = append(d.changeHashes, [32]byte(change.Hash))
	d.changeIndex[change.Hash.String()] = change
	d.deps = d.mergeHeadsLocked(change)
	return patches, nil
}

func (d *Doc) missingDepsLocked(change Change) []ChangeHash {
	if len(change.Deps) == 0 {
		return nil
	}
	missing := make([]ChangeHash, 0, len(change.Deps))
	for _, dep := range change.Deps {
		if _, ok := d.changeIndex[dep.String()]; !ok {
			missing = append(missing, dep)
		}
	}
	return missing
}

func (d *Doc) mergeHeadsLocked(change Change) []ChangeHash {
	heads := make(map[string]ChangeHash, len(d.deps)+1)
	for _, head := range d.deps {
		heads[head.String()] = head
	}
	for _, dep := range change.Deps {
		delete(heads, dep.String())
	}
	heads[change.Hash.String()] = change.Hash

	out := make([]ChangeHash, 0, len(heads))
	for _, head := range heads {
		out = append(out, head)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].String() < out[j].String()
	})
	return out
}

func (d *Doc) newLocalOpLocked(action string, obj ObjID, prop Prop, value Value) Op {
	d.maxOp++
	return Op{
		ID: OpID{
			Counter: d.maxOp,
			Actor:   d.actorID.String(),
		},
		Action: action,
		Obj:    obj,
		Prop:   prop,
		Value:  value.Clone(),
	}
}

func (d *Doc) newLocalRunOpLocked(action string, obj ObjID, runLength int) Op {
	width := runLength
	if width < 1 {
		width = 1
	}
	start := d.maxOp + 1
	d.maxOp += uint64(width)
	return Op{ID: OpID{Counter: start, Actor: d.actorID.String()}, Action: action, Obj: obj}
}

func compressOpIDRuns(ids []OpID) []OpIDRun {
	if len(ids) == 0 {
		return nil
	}
	runs := make([]OpIDRun, 0, len(ids))
	for _, id := range ids {
		if len(runs) > 0 {
			last := &runs[len(runs)-1]
			if last.Actor == id.Actor && last.Start+last.Count == id.Counter {
				last.Count++
				continue
			}
		}
		runs = append(runs, OpIDRun{Actor: id.Actor, Start: id.Counter, Count: 1})
	}
	return runs
}

func expandOpIDRuns(runs []OpIDRun) []OpID {
	var ids []OpID
	for _, run := range runs {
		for i := uint64(0); i < run.Count; i++ {
			ids = append(ids, OpID{Counter: run.Start + i, Actor: run.Actor})
		}
	}
	return ids
}

func (d *Doc) newObjectIDLocked() ObjID {
	d.maxOp++
	return ObjID(fmt.Sprintf("%s-%d", d.actorID.String(), d.maxOp))
}

func (d *Doc) objectLocked(obj ObjID) (*object, error) {
	target, ok := d.objects[obj]
	if !ok {
		return nil, fmt.Errorf("object %s not found", obj)
	}
	return target, nil
}

func (d *Doc) ensureObjectForValueLocked(value Value) {
	if !value.IsObject() {
		return
	}
	if _, ok := d.objects[value.Obj]; ok {
		return
	}
	switch value.Kind {
	case ValueKindMap:
		d.objects[value.Obj] = newMapObject()
	case ValueKindList:
		d.objects[value.Obj] = newListObject(objectKindList)
	case ValueKindText:
		d.objects[value.Obj] = newListObject(objectKindText)
	}
}

func (d *Doc) applyOpLocked(op Op) (Patch, error) {
	target, err := d.objectLocked(op.Obj)
	if err != nil {
		return Patch{}, err
	}
	d.ensureObjectForValueLocked(op.Value)

	switch op.Action {
	case "put":
		return d.applyPutLocked(target, op)
	case "delete":
		return d.applyDeleteLocked(target, op)
	case "revive":
		return d.applyReviveLocked(target, op)
	case "increment":
		return d.applyIncrementLocked(target, op)
	case "insert":
		return d.applyInsertLocked(target, op)
	case "splice":
		return d.applySpliceLocked(target, op)
	default:
		return Patch{}, fmt.Errorf("unknown op action %q", op.Action)
	}
}

const maxDeleteRunExpansion uint64 = 1 << 20

func (d *Doc) applySpliceLocked(target *object, op Op) (Patch, error) {
	if target.Kind != objectKindText {
		return Patch{}, fmt.Errorf("splice is only supported on text objects")
	}
	var totalDeletes uint64
	for _, run := range op.DeleteRuns {
		if run.Count > maxDeleteRunExpansion-totalDeletes || run.Start > ^uint64(0)-run.Count {
			return Patch{}, fmt.Errorf("splice delete run exceeds limit (%d)", maxDeleteRunExpansion)
		}
		totalDeletes += run.Count
		for i := uint64(0); i < run.Count; i++ {
			id := OpID{Counter: run.Start + i, Actor: run.Actor}
			if _, ok := target.seq.setVisibility(id, true, op.ID); !ok {
				return Patch{}, fmt.Errorf("splice element %s not found", id.String())
			}
		}
	}
	afterID, hasAfter, err := parseOpIDRef(op.After)
	if err != nil {
		return Patch{}, err
	}
	for i, runeValue := range []rune(op.Run) {
		id := OpID{Counter: op.ID.Counter + uint64(i), Actor: op.ID.Actor}
		if target.seq.contains(id) {
			afterID, hasAfter = id, true
			continue
		}
		elem := listElem{
			ID:           id,
			After:        formatOpIDRef(afterID, hasAfter),
			Value:        StringValue(string(runeValue)),
			VisibilityID: id,
		}
		target.seq.insertAfter(afterID, hasAfter, elem)
		afterID, hasAfter = id, true
	}
	index := 0
	if op.Run != "" {
		index = target.seq.visibleIndexOf(op.ID)
	}
	return Patch{Obj: op.Obj, Prop: Prop(strconv.Itoa(index)), Action: "splice", Value: StringValue(op.Run)}, nil
}

func (d *Doc) applyPutLocked(target *object, op Op) (Patch, error) {
	switch target.Kind {
	case objectKindMap:
		current := target.Map[string(op.Prop)]
		if current.ID.Actor == "" || op.ID.Greater(current.ID) {
			target.Map[string(op.Prop)] = mapEntry{Value: op.Value.Clone(), ID: op.ID}
			return Patch{Obj: op.Obj, Prop: op.Prop, Action: "put", Value: op.Value.Clone()}, nil
		}
		return Patch{}, nil
	default:
		return Patch{}, fmt.Errorf("put is only supported on map objects")
	}
}

func (d *Doc) applyDeleteLocked(target *object, op Op) (Patch, error) {
	switch target.Kind {
	case objectKindMap:
		current := target.Map[string(op.Prop)]
		if current.ID.Actor == "" || op.ID.Greater(current.ID) {
			// Retain the value on the tombstone so a concurrent increment that
			// wins the ordering can resurrect the same value in either order.
			target.Map[string(op.Prop)] = mapEntry{Value: current.Value.Clone(), ID: op.ID, Deleted: true}
			return Patch{Obj: op.Obj, Prop: op.Prop, Action: "delete"}, nil
		}
		return Patch{}, nil
	case objectKindList, objectKindText:
		if elemID, ok, err := parseOpIDProp(op.Prop); err == nil && ok {
			target.seq.setVisibility(elemID, true, op.ID)
		}
		return Patch{Obj: op.Obj, Prop: op.Prop, Action: "delete"}, nil
	default:
		return Patch{}, fmt.Errorf("delete is not supported on %s objects", target.Kind)
	}
}

func (d *Doc) applyReviveLocked(target *object, op Op) (Patch, error) {
	if target.Kind != objectKindList && target.Kind != objectKindText {
		return Patch{}, fmt.Errorf("revive is only supported on list-like objects")
	}
	elemID, ok, err := parseOpIDProp(op.Prop)
	if err != nil || !ok {
		return Patch{}, fmt.Errorf("element %s not found", string(op.Prop))
	}
	elem, found := target.seq.setVisibility(elemID, false, op.ID)
	if !found {
		return Patch{}, fmt.Errorf("element %s not found", elemID.String())
	}
	return Patch{Obj: op.Obj, Prop: op.Prop, Action: "revive", Value: elem.Value.Clone()}, nil
}

func (d *Doc) applyIncrementLocked(target *object, op Op) (Patch, error) {
	switch target.Kind {
	case objectKindMap:
		current := target.Map[string(op.Prop)]
		if current.Deleted && current.ID.Actor != "" && !op.ID.Greater(current.ID) {
			// The deletion this increment races with has the greater ID, so
			// the increment must not resurrect the key (in either order).
			return Patch{}, nil
		}
		next := current
		if current.ID.Actor == "" || op.ID.Greater(current.ID) {
			next.ID = op.ID
		}
		if current.Value.Kind == ValueKindCounter {
			next.Value = CounterValue(current.Value.Counter + op.Value.Counter)
		} else if current.Value.Kind == ValueKindInt {
			next.Value = IntValue(current.Value.Int + op.Value.Counter)
		} else {
			next.Value = CounterValue(op.Value.Counter)
		}
		next.Deleted = false
		target.Map[string(op.Prop)] = next
		return Patch{Obj: op.Obj, Prop: op.Prop, Action: "increment", Value: next.Value.Clone()}, nil
	default:
		return Patch{}, fmt.Errorf("increment is only supported on map objects")
	}
}

func (d *Doc) applyInsertLocked(target *object, op Op) (Patch, error) {
	if target.Kind != objectKindList && target.Kind != objectKindText {
		return Patch{}, fmt.Errorf("insert is only supported on list-like objects")
	}
	afterID, hasAfter, err := parseOpIDRef(op.After)
	if err != nil {
		return Patch{}, err
	}
	if !target.seq.contains(op.ID) {
		target.seq.insertAfter(afterID, hasAfter, listElem{
			ID:           op.ID,
			After:        op.After,
			Value:        op.Value.Clone(),
			VisibilityID: op.ID,
		})
	}

	index := target.seq.visibleIndexOf(op.ID)
	return Patch{
		Obj:    op.Obj,
		Prop:   Prop(strconv.Itoa(index)),
		Action: "insert",
		Value:  op.Value.Clone(),
	}, nil
}

func (d *Doc) afterIDLocked(target *object, index int) (string, error) {
	if index < 0 {
		return "", fmt.Errorf("negative list index")
	}
	if index == 0 {
		return "", nil
	}
	if index > target.seq.visibleLength() {
		return "", fmt.Errorf("list index %d out of range", index)
	}
	elemID, ok := target.seq.visibleIDAt(index - 1)
	if !ok {
		return "", fmt.Errorf("list index %d out of range", index)
	}
	return elemID.String(), nil
}

func (d *Doc) listValueLocked(target *object, index int) (Value, error) {
	elem, ok := target.seq.visibleAt(index)
	if !ok {
		return Value{}, fmt.Errorf("list index %d out of range", index)
	}
	return elem.Value.Clone(), nil
}

func newMapObject() *object {
	return &object{
		Kind: objectKindMap,
		Map:  make(map[string]mapEntry),
	}
}

// parseOpIDRef decodes the "counter@actor" reference an insert or splice stores
// in its After field. An empty reference means the head of the sequence.
func parseOpIDRef(ref string) (OpID, bool, error) {
	if ref == "" {
		return OpID{}, false, nil
	}
	at := strings.IndexByte(ref, '@')
	if at <= 0 || at == len(ref)-1 {
		return OpID{}, false, fmt.Errorf("malformed element reference %q", ref)
	}
	counter, err := strconv.ParseUint(ref[:at], 10, 64)
	if err != nil {
		return OpID{}, false, fmt.Errorf("malformed element reference %q", ref)
	}
	return OpID{Counter: counter, Actor: ref[at+1:]}, true, nil
}

// formatOpIDRef encodes a reference for storage in an element or an operation.
func formatOpIDRef(id OpID, has bool) string {
	if !has {
		return ""
	}
	return id.String()
}

// parseOpIDProp decodes the element identity that a delete or revive operation
// carries in its Prop field.
func parseOpIDProp(prop Prop) (OpID, bool, error) {
	return parseOpIDRef(string(prop))
}

// normalizeSeqOrder rebuilds the document order of a decoded sequence. A
// snapshot already stores document order, so this only repairs input that a
// different writer, or a fuzzer, produced.
func normalizeSeqOrder(s *seq) {
	if s == nil || s.length() < 2 {
		return
	}
	elems := s.elems()
	ordered := orderListElems(elems)
	if len(ordered) != len(elems) {
		return
	}
	same := true
	for i := range ordered {
		if ordered[i].ID != elems[i].ID {
			same = false
			break
		}
	}
	if same {
		return
	}
	s.reset(ordered)
}

// orderListElems sorts elements into replicated growable array order: a child
// follows its reference, and siblings run from the newest identity to the oldest.
func orderListElems(elems []listElem) []listElem {
	children := make(map[string][]listElem, len(elems))
	for _, elem := range elems {
		children[elem.After] = append(children[elem.After], elem)
	}
	for after := range children {
		sort.Slice(children[after], func(i, j int) bool {
			// Later inserts at the same logical cursor position precede the
			// older sibling subtree. This preserves ordinary text-splice
			// semantics while retaining deterministic actor/counter ordering.
			return children[after][i].ID.Greater(children[after][j].ID)
		})
	}

	ordered := make([]listElem, 0, len(elems))
	visited := make(map[string]bool, len(elems))
	var walk func(after string)
	walk = func(after string) {
		for _, child := range children[after] {
			id := child.ID.String()
			if visited[id] {
				continue
			}
			visited[id] = true
			ordered = append(ordered, child)
			walk(id)
		}
	}
	walk("")
	if len(ordered) != len(elems) {
		remaining := make([]listElem, 0, len(elems)-len(ordered))
		for _, elem := range elems {
			if !visited[elem.ID.String()] {
				remaining = append(remaining, elem)
			}
		}
		sort.Slice(remaining, func(i, j int) bool {
			if remaining[i].After != remaining[j].After {
				return remaining[i].After < remaining[j].After
			}
			return remaining[i].ID.Less(remaining[j].ID)
		})
		for _, elem := range remaining {
			if visited[elem.ID.String()] {
				continue
			}
			visited[elem.ID.String()] = true
			ordered = append(ordered, elem)
			walk(elem.ID.String())
		}
	}
	return ordered
}

func newListObject(kind objectKind) *object {
	return &object{
		Kind: kind,
		seq:  newSeq(),
	}
}

func cloneObject(obj *object) *object {
	out := &object{
		Kind: obj.Kind,
	}
	if obj.Map != nil {
		out.Map = make(map[string]mapEntry, len(obj.Map))
		for key, value := range obj.Map {
			value.Value = value.Value.Clone()
			out.Map[key] = value
		}
	}
	if obj.seq != nil {
		out.seq = obj.seq.clone()
	}
	return out
}

func fireHooks(hooks []changeHook, patches []Patch) {
	if len(hooks) == 0 || len(patches) == 0 {
		return
	}
	cloned := append([]Patch(nil), patches...)
	for _, hook := range hooks {
		hook.fn(cloned)
	}
}

func marshalJSON(value any) ([]byte, error) {
	return jsonMarshal(value)
}

func unmarshalJSON(data []byte, value any) error {
	return jsonUnmarshal(data, value)
}
