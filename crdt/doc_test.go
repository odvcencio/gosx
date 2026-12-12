package crdt

import (
	"strconv"
	"testing"

	crdtsync "m31labs.dev/gosx/crdt/sync"
)

func TestNewDocChecked(t *testing.T) {
	doc, err := NewDocChecked()
	if err != nil {
		t.Fatalf("NewDocChecked: %v", err)
	}
	if doc == nil {
		t.Fatal("expected document")
	}
	if doc.actorID == (ActorID{}) {
		t.Fatal("expected non-zero actor id")
	}
}

func TestDocPutCommitSaveLoad(t *testing.T) {
	doc := NewDoc()
	if err := doc.Put(Root, "title", StringValue("hello")); err != nil {
		t.Fatalf("put title: %v", err)
	}
	hash, err := doc.Commit("set title")
	if err != nil {
		t.Fatalf("commit: %v", err)
	}
	if hash == (ChangeHash{}) {
		t.Fatal("expected non-zero change hash")
	}

	saved, err := doc.Save()
	if err != nil {
		t.Fatalf("save doc: %v", err)
	}
	loaded, err := Load(saved)
	if err != nil {
		t.Fatalf("load saved doc: %v", err)
	}

	value, _, err := loaded.Get(Root, "title")
	if err != nil {
		t.Fatalf("get loaded title: %v", err)
	}
	if value.Str != "hello" {
		t.Fatalf("expected title hello, got %#v", value)
	}
}

func TestDocMergeConvergesAcrossForks(t *testing.T) {
	base := NewDoc()
	if err := base.Put(Root, "title", StringValue("base")); err != nil {
		t.Fatalf("seed title: %v", err)
	}
	if _, err := base.Commit("seed"); err != nil {
		t.Fatalf("commit seed: %v", err)
	}

	left, err := base.Fork()
	if err != nil {
		t.Fatalf("fork left: %v", err)
	}
	right, err := base.Fork()
	if err != nil {
		t.Fatalf("fork right: %v", err)
	}
	actor, err := NewActorID()
	if err != nil {
		t.Fatalf("new actor id: %v", err)
	}
	right.actorID = actor

	if err := left.Put(Root, "title", StringValue("left")); err != nil {
		t.Fatalf("left put: %v", err)
	}
	if _, err := left.Commit("left"); err != nil {
		t.Fatalf("commit left: %v", err)
	}

	if err := right.Put(Root, "title", StringValue("right")); err != nil {
		t.Fatalf("right put: %v", err)
	}
	if _, err := right.Commit("right"); err != nil {
		t.Fatalf("commit right: %v", err)
	}

	leftMerged, err := left.Fork()
	if err != nil {
		t.Fatalf("fork left merged: %v", err)
	}
	rightMerged, err := right.Fork()
	if err != nil {
		t.Fatalf("fork right merged: %v", err)
	}
	if err := leftMerged.Merge(right); err != nil {
		t.Fatalf("merge right into left: %v", err)
	}
	if err := rightMerged.Merge(left); err != nil {
		t.Fatalf("merge left into right: %v", err)
	}

	leftValue, _, err := leftMerged.Get(Root, "title")
	if err != nil {
		t.Fatalf("left merged title: %v", err)
	}
	rightValue, _, err := rightMerged.Get(Root, "title")
	if err != nil {
		t.Fatalf("right merged title: %v", err)
	}
	if leftValue.Str != rightValue.Str {
		t.Fatalf("expected merge convergence, got left=%q right=%q", leftValue.Str, rightValue.Str)
	}
}

func TestDocSyncMessagesConverge(t *testing.T) {
	server := NewDoc()
	client := NewDoc()
	serverState := crdtsync.NewState()
	clientState := crdtsync.NewState()

	if err := server.Put(Root, "title", StringValue("server")); err != nil {
		t.Fatalf("server seed put: %v", err)
	}
	if _, err := server.Commit("seed"); err != nil {
		t.Fatalf("commit seed: %v", err)
	}

	exchangeDocs(t, server, serverState, client, clientState)

	clientValue, _, err := client.Get(Root, "title")
	if err != nil {
		t.Fatalf("client synced title: %v", err)
	}
	if clientValue.Str != "server" {
		t.Fatalf("expected client title server, got %q", clientValue.Str)
	}

	if err := client.Put(Root, "subtitle", StringValue("from client")); err != nil {
		t.Fatalf("client subtitle put: %v", err)
	}
	if _, err := client.Commit("client update"); err != nil {
		t.Fatalf("commit client update: %v", err)
	}

	exchangeDocs(t, server, serverState, client, clientState)

	serverValue, _, err := server.Get(Root, "subtitle")
	if err != nil {
		t.Fatalf("server synced subtitle: %v", err)
	}
	if serverValue.Str != "from client" {
		t.Fatalf("expected server subtitle from client, got %q", serverValue.Str)
	}

	if _, ok := server.GenerateSyncMessage(serverState); ok {
		t.Fatal("expected synced server to have no further messages")
	}
	if _, ok := client.GenerateSyncMessage(clientState); ok {
		t.Fatal("expected synced client to have no further messages")
	}
}

func TestDocSyncNeedRecoversMissingHeadChange(t *testing.T) {
	server := NewDoc()
	client := NewDoc()
	serverState := crdtsync.NewState()
	clientState := crdtsync.NewState()

	if err := server.Put(Root, "title", StringValue("server")); err != nil {
		t.Fatalf("server seed put: %v", err)
	}
	hash, err := server.Commit("seed")
	if err != nil {
		t.Fatalf("commit seed: %v", err)
	}

	full, ok := server.GenerateSyncMessage(serverState)
	if !ok {
		t.Fatal("expected initial server sync message")
	}
	decoded, err := crdtsync.DecodeMessage(full)
	if err != nil {
		t.Fatalf("decode initial sync: %v", err)
	}
	headOnly, err := crdtsync.EncodeMessage(crdtsync.Message{
		Version: crdtsync.MessageTypeV1,
		Heads:   decoded.Heads,
	})
	if err != nil {
		t.Fatalf("encode head-only sync: %v", err)
	}
	if err := client.ReceiveSyncMessage(clientState, headOnly); err != nil {
		t.Fatalf("client receive head-only sync: %v", err)
	}

	needMsg, ok := client.GenerateSyncMessage(clientState)
	if !ok {
		t.Fatal("expected client to request missing head")
	}
	need, err := crdtsync.DecodeMessage(needMsg)
	if err != nil {
		t.Fatalf("decode need sync: %v", err)
	}
	if len(need.Need) != 1 || need.Need[0] != [32]byte(hash) {
		t.Fatalf("need = %#v, want committed hash %#v", need.Need, hash)
	}

	if err := server.ReceiveSyncMessage(serverState, needMsg); err != nil {
		t.Fatalf("server receive need sync: %v", err)
	}
	retry, ok := server.GenerateSyncMessage(serverState)
	if !ok {
		t.Fatal("expected server to resend requested change")
	}
	retryDecoded, err := crdtsync.DecodeMessage(retry)
	if err != nil {
		t.Fatalf("decode retry sync: %v", err)
	}
	if len(retryDecoded.Changes) != 1 {
		t.Fatalf("retry changes = %d, want 1", len(retryDecoded.Changes))
	}
	if err := client.ReceiveSyncMessage(clientState, retry); err != nil {
		t.Fatalf("client receive retry sync: %v", err)
	}

	clientValue, _, err := client.Get(Root, "title")
	if err != nil {
		t.Fatalf("client synced title: %v", err)
	}
	if clientValue.Str != "server" {
		t.Fatalf("expected client title server, got %q", clientValue.Str)
	}
}

func TestDocSyncBloomSkipsLikelyKnownChangeAndNeedRecovers(t *testing.T) {
	server := NewDoc()
	client := NewDoc()
	serverState := crdtsync.NewState()
	clientState := crdtsync.NewState()

	if err := server.Put(Root, "title", StringValue("server")); err != nil {
		t.Fatalf("server seed put: %v", err)
	}
	hash, err := server.Commit("seed")
	if err != nil {
		t.Fatalf("commit seed: %v", err)
	}
	serverState.MarkPeerBloom(crdtsync.NewBloomFilterForHashes([][32]byte{[32]byte(hash)}))

	headOnly, ok := server.GenerateSyncMessage(serverState)
	if !ok {
		t.Fatal("expected initial server sync message")
	}
	headOnlyDecoded, err := crdtsync.DecodeMessage(headOnly)
	if err != nil {
		t.Fatalf("decode head-only sync: %v", err)
	}
	if len(headOnlyDecoded.Changes) != 0 {
		t.Fatalf("expected bloom to suppress change body, got %d changes", len(headOnlyDecoded.Changes))
	}
	if headOnlyDecoded.Bloom == nil || !headOnlyDecoded.Bloom.MaybeContains([32]byte(hash)) {
		t.Fatal("expected sync message to advertise local bloom membership")
	}
	if err := client.ReceiveSyncMessage(clientState, headOnly); err != nil {
		t.Fatalf("client receive head-only sync: %v", err)
	}

	needMsg, ok := client.GenerateSyncMessage(clientState)
	if !ok {
		t.Fatal("expected client to request missing head")
	}
	if err := server.ReceiveSyncMessage(serverState, needMsg); err != nil {
		t.Fatalf("server receive need: %v", err)
	}
	retry, ok := server.GenerateSyncMessage(serverState)
	if !ok {
		t.Fatal("expected requested change resend despite bloom")
	}
	retryDecoded, err := crdtsync.DecodeMessage(retry)
	if err != nil {
		t.Fatalf("decode retry: %v", err)
	}
	if len(retryDecoded.Changes) != 1 {
		t.Fatalf("retry changes = %d, want 1", len(retryDecoded.Changes))
	}
}

func TestDocSyncRequestsMissingDepsInsteadOfApplyingOutOfOrderChange(t *testing.T) {
	server := NewDoc()
	client := NewDoc()
	clientState := crdtsync.NewState()

	if err := server.Put(Root, "title", StringValue("one")); err != nil {
		t.Fatalf("server first put: %v", err)
	}
	first, err := server.Commit("first")
	if err != nil {
		t.Fatalf("commit first: %v", err)
	}
	if err := server.Put(Root, "subtitle", StringValue("two")); err != nil {
		t.Fatalf("server second put: %v", err)
	}
	second, err := server.Commit("second")
	if err != nil {
		t.Fatalf("commit second: %v", err)
	}
	if len(server.changes) != 2 {
		t.Fatalf("server changes = %d, want 2", len(server.changes))
	}

	secondChunk, _, err := EncodeChangeChunk(server.changes[1])
	if err != nil {
		t.Fatalf("encode second change: %v", err)
	}
	msg, err := crdtsync.EncodeMessage(crdtsync.Message{
		Version: crdtsync.MessageTypeV1,
		Heads:   [][32]byte{[32]byte(second)},
		Changes: [][]byte{secondChunk},
	})
	if err != nil {
		t.Fatalf("encode out-of-order sync: %v", err)
	}
	if err := client.ReceiveSyncMessage(clientState, msg); err != nil {
		t.Fatalf("client receive out-of-order sync: %v", err)
	}
	if _, _, err := client.Get(Root, "subtitle"); err == nil {
		t.Fatal("expected out-of-order change not to apply before deps arrive")
	}

	needed := clientState.Needed()
	neededSet := map[[32]byte]bool{}
	for _, hash := range needed {
		neededSet[hash] = true
	}
	if len(needed) != 2 || !neededSet[[32]byte(first)] || !neededSet[[32]byte(second)] {
		t.Fatalf("needed = %#v, want first and second hashes", needed)
	}
}

func TestDocListMergeConvergesAcrossForks(t *testing.T) {
	base := NewDoc()
	items, err := base.MakeList(Root, "items")
	if err != nil {
		t.Fatalf("make list: %v", err)
	}
	if _, err := base.Commit("init list"); err != nil {
		t.Fatalf("commit init list: %v", err)
	}

	left, err := base.Fork()
	if err != nil {
		t.Fatalf("fork left: %v", err)
	}
	right, err := base.Fork()
	if err != nil {
		t.Fatalf("fork right: %v", err)
	}
	actor, err := NewActorID()
	if err != nil {
		t.Fatalf("new actor id: %v", err)
	}
	right.actorID = actor

	if err := left.InsertAt(items, 0, StringValue("left")); err != nil {
		t.Fatalf("left insert: %v", err)
	}
	if _, err := left.Commit("left insert"); err != nil {
		t.Fatalf("commit left insert: %v", err)
	}

	if err := right.InsertAt(items, 0, StringValue("right")); err != nil {
		t.Fatalf("right insert: %v", err)
	}
	if _, err := right.Commit("right insert"); err != nil {
		t.Fatalf("commit right insert: %v", err)
	}

	leftMerged, err := left.Fork()
	if err != nil {
		t.Fatalf("fork left merged: %v", err)
	}
	rightMerged, err := right.Fork()
	if err != nil {
		t.Fatalf("fork right merged: %v", err)
	}
	if err := leftMerged.Merge(right); err != nil {
		t.Fatalf("merge right into left: %v", err)
	}
	if err := rightMerged.Merge(left); err != nil {
		t.Fatalf("merge left into right: %v", err)
	}

	leftValues := listStrings(t, leftMerged, items)
	rightValues := listStrings(t, rightMerged, items)
	if len(leftValues) != 2 {
		t.Fatalf("expected 2 merged list values, got %#v", leftValues)
	}
	if len(rightValues) != 2 {
		t.Fatalf("expected 2 merged list values, got %#v", rightValues)
	}
	if leftValues[0] != rightValues[0] || leftValues[1] != rightValues[1] {
		t.Fatalf("expected list convergence, got left=%#v right=%#v", leftValues, rightValues)
	}
	if !containsString(leftValues, "left") || !containsString(leftValues, "right") {
		t.Fatalf("expected merged list to contain both inserts, got %#v", leftValues)
	}
}

func TestMakeTextAndInsert(t *testing.T) {
	doc := NewDoc()
	textID, err := doc.MakeText(Root, "content")
	if err != nil {
		t.Fatal(err)
	}
	if textID == "" {
		t.Fatal("expected non-empty text object ID")
	}

	// Insert characters
	if err := doc.InsertAt(textID, 0, StringValue("H")); err != nil {
		t.Fatal(err)
	}
	if err := doc.InsertAt(textID, 1, StringValue("i")); err != nil {
		t.Fatal(err)
	}

	_, err = doc.Commit("add text")
	if err != nil {
		t.Fatal(err)
	}

	// Verify the text object exists and has the right kind
	val, _, err := doc.Get(Root, "content")
	if err != nil {
		t.Fatal(err)
	}
	if val.Kind != ValueKindText {
		t.Fatalf("expected text kind, got %s", val.Kind)
	}
}

func TestTextToString(t *testing.T) {
	doc := NewDoc()
	textID, err := doc.MakeText(Root, "content")
	if err != nil {
		t.Fatal(err)
	}
	for i, ch := range "Hello, world!" {
		if err := doc.InsertAt(textID, uint64(i), StringValue(string(ch))); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := doc.Commit("write"); err != nil {
		t.Fatal(err)
	}

	str, err := doc.TextToString(textID)
	if err != nil {
		t.Fatal(err)
	}
	if str != "Hello, world!" {
		t.Fatalf("expected %q, got %q", "Hello, world!", str)
	}
}

func TestTextToStringEmpty(t *testing.T) {
	doc := NewDoc()
	textID, err := doc.MakeText(Root, "content")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := doc.Commit("empty"); err != nil {
		t.Fatal(err)
	}

	str, err := doc.TextToString(textID)
	if err != nil {
		t.Fatal(err)
	}
	if str != "" {
		t.Fatalf("expected empty string, got %q", str)
	}
}

func TestListLen(t *testing.T) {
	doc := NewDoc()
	textID, err := doc.MakeText(Root, "content")
	if err != nil {
		t.Fatal(err)
	}
	for i, ch := range "abc" {
		if err := doc.InsertAt(textID, uint64(i), StringValue(string(ch))); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := doc.Commit("write"); err != nil {
		t.Fatal(err)
	}

	n, err := doc.ListLen(textID)
	if err != nil {
		t.Fatal(err)
	}
	if n != 3 {
		t.Fatalf("expected 3, got %d", n)
	}
}

func TestDeleteAt(t *testing.T) {
	doc := NewDoc()
	textID, err := doc.MakeText(Root, "content")
	if err != nil {
		t.Fatal(err)
	}

	// Insert "abc"
	for i, ch := range "abc" {
		if err := doc.InsertAt(textID, uint64(i), StringValue(string(ch))); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := doc.Commit("insert"); err != nil {
		t.Fatal(err)
	}

	// Delete index 1 ("b")
	if err := doc.DeleteAt(textID, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := doc.Commit("delete"); err != nil {
		t.Fatal(err)
	}

	// Should be "ac" now
	str, err := doc.TextToString(textID)
	if err != nil {
		t.Fatal(err)
	}
	if str != "ac" {
		t.Fatalf("expected %q, got %q", "ac", str)
	}

	// Length should be 2
	n, err := doc.ListLen(textID)
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("expected 2, got %d", n)
	}
}

func TestDeleteAtBounds(t *testing.T) {
	doc := NewDoc()
	textID, err := doc.MakeText(Root, "content")
	if err != nil {
		t.Fatal(err)
	}
	if err := doc.InsertAt(textID, 0, StringValue("a")); err != nil {
		t.Fatal(err)
	}
	if _, err := doc.Commit("insert"); err != nil {
		t.Fatal(err)
	}

	// Out of bounds should error
	err = doc.DeleteAt(textID, 5)
	if err == nil {
		t.Fatal("expected error for out-of-bounds index")
	}
}

func exchangeDocs(t *testing.T, left *Doc, leftState *crdtsync.State, right *Doc, rightState *crdtsync.State) {
	t.Helper()
	for i := 0; i < 8; i++ {
		progress := false
		if msg, ok := left.GenerateSyncMessage(leftState); ok {
			progress = true
			if err := right.ReceiveSyncMessage(rightState, msg); err != nil {
				t.Fatalf("receive right sync message: %v", err)
			}
		}
		if msg, ok := right.GenerateSyncMessage(rightState); ok {
			progress = true
			if err := left.ReceiveSyncMessage(leftState, msg); err != nil {
				t.Fatalf("receive left sync message: %v", err)
			}
		}
		if !progress {
			return
		}
	}
	t.Fatal("sync exchange did not converge")
}

func listStrings(t *testing.T, doc *Doc, obj ObjID) []string {
	t.Helper()
	values := []string{}
	for index := 0; ; index += 1 {
		value, _, err := doc.Get(obj, Prop(strconv.Itoa(index)))
		if err != nil {
			return values
		}
		values = append(values, value.Str)
	}
}

func containsString(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func TestForksGetDistinctActorsAndConverge(t *testing.T) {
	base := NewDoc()
	if err := base.Put(Root, "title", StringValue("base")); err != nil {
		t.Fatal(err)
	}
	if _, err := base.Commit("seed"); err != nil {
		t.Fatal(err)
	}
	left, err := base.Fork()
	if err != nil {
		t.Fatal(err)
	}
	right, err := base.Fork()
	if err != nil {
		t.Fatal(err)
	}
	if left.ActorID() == right.ActorID() {
		t.Fatal("forks share an actor id")
	}
	if left.ActorID() == base.ActorID() || right.ActorID() == base.ActorID() {
		t.Fatal("fork keeps the parent actor id")
	}
	if err := left.Put(Root, "title", StringValue("left")); err != nil {
		t.Fatal(err)
	}
	if _, err := left.Commit("left"); err != nil {
		t.Fatal(err)
	}
	if err := right.Put(Root, "title", StringValue("right")); err != nil {
		t.Fatal(err)
	}
	if _, err := right.Commit("right"); err != nil {
		t.Fatal(err)
	}
	if err := left.Merge(right); err != nil {
		t.Fatal(err)
	}
	if err := right.Merge(left); err != nil {
		t.Fatal(err)
	}
	lv, _, err := left.Get(Root, "title")
	if err != nil {
		t.Fatal(err)
	}
	rv, _, err := right.Get(Root, "title")
	if err != nil {
		t.Fatal(err)
	}
	if lv.Str != rv.Str {
		t.Fatalf("forks diverged: left=%q right=%q", lv.Str, rv.Str)
	}
}

func TestSaveSnapshotContainsOnlyCommittedHistory(t *testing.T) {
	doc := NewDoc()
	fired := false
	doc.OnChange(func([]Patch) {
		if fired {
			return
		}
		fired = true
		_ = doc.Put(Root, "b", StringValue("from-hook"))
	})
	if err := doc.Put(Root, "a", StringValue("first")); err != nil {
		t.Fatal(err)
	}
	saved, err := doc.Save()
	if err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(saved)
	if err != nil {
		t.Fatal(err)
	}
	peer := NewDoc()
	if err := peer.Merge(loaded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"a", "b"} {
		v, _, lerr := loaded.Get(Root, Prop(key))
		if lerr != nil {
			continue
		}
		pv, _, perr := peer.Get(Root, Prop(key))
		if perr != nil || pv.Str != v.Str {
			t.Fatalf("key %q visible in loaded snapshot (%q) but peer has %q err=%v", key, v.Str, pv.Str, perr)
		}
	}
}

func counterDoc(t *testing.T, hexActor string) *Doc {
	t.Helper()
	doc := newDocWithActor(mustTestActor(t, hexActor))
	if err := doc.Put(Root, "count", CounterValue(10)); err != nil {
		t.Fatal(err)
	}
	if _, err := doc.Commit("seed"); err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestConcurrentIncrementAndDeleteConverge(t *testing.T) {
	const lowHex = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const highHex = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

	// Lower actor increments, higher actor deletes: delete wins in both orders.
	low := counterDoc(t, lowHex)
	high := counterDoc(t, highHex)
	if err := low.Increment(Root, "count", 5); err != nil {
		t.Fatal(err)
	}
	if _, err := low.Commit("inc"); err != nil {
		t.Fatal(err)
	}
	if err := high.Delete(Root, "count"); err != nil {
		t.Fatal(err)
	}
	if _, err := high.Commit("del"); err != nil {
		t.Fatal(err)
	}
	if err := low.Merge(high); err != nil {
		t.Fatal(err)
	}
	if err := high.Merge(low); err != nil {
		t.Fatal(err)
	}
	if _, _, err := low.Get(Root, "count"); err == nil {
		t.Fatal("increment-first replica kept the deleted counter")
	}
	if _, _, err := high.Get(Root, "count"); err == nil {
		t.Fatal("delete-first replica resurrected the counter")
	}

	// Higher actor increments, lower actor deletes: increment wins, value converges.
	low2 := counterDoc(t, lowHex)
	high2 := counterDoc(t, highHex)
	if err := high2.Increment(Root, "count", 5); err != nil {
		t.Fatal(err)
	}
	if _, err := high2.Commit("inc"); err != nil {
		t.Fatal(err)
	}
	if err := low2.Delete(Root, "count"); err != nil {
		t.Fatal(err)
	}
	if _, err := low2.Commit("del"); err != nil {
		t.Fatal(err)
	}
	if err := high2.Merge(low2); err != nil {
		t.Fatal(err)
	}
	if err := low2.Merge(high2); err != nil {
		t.Fatal(err)
	}
	for name, d := range map[string]*Doc{"increment-first": high2, "delete-first": low2} {
		v, _, err := d.Get(Root, "count")
		if err != nil {
			t.Fatalf("%s replica lost the counter: %v", name, err)
		}
		if v.Counter != 15 {
			t.Fatalf("%s replica counter = %d, want 15", name, v.Counter)
		}
	}

	// Concurrent increments against the same counter both add.
	low3 := counterDoc(t, lowHex)
	high3 := counterDoc(t, highHex)
	if err := low3.Increment(Root, "count", 5); err != nil {
		t.Fatal(err)
	}
	if _, err := low3.Commit("inc"); err != nil {
		t.Fatal(err)
	}
	if err := high3.Increment(Root, "count", 7); err != nil {
		t.Fatal(err)
	}
	if _, err := high3.Commit("inc"); err != nil {
		t.Fatal(err)
	}
	if err := low3.Merge(high3); err != nil {
		t.Fatal(err)
	}
	if err := high3.Merge(low3); err != nil {
		t.Fatal(err)
	}
	for name, d := range map[string]*Doc{"low-first": low3, "high-first": high3} {
		v, _, err := d.Get(Root, "count")
		if err != nil {
			t.Fatal(err)
		}
		if v.Counter != 22 {
			t.Fatalf("%s replica counter = %d, want 22", name, v.Counter)
		}
	}
}

func TestRejectedRemoteChangeDoesNotMutate(t *testing.T) {
	doc := NewDoc()
	if err := doc.Increment(Root, "count", 10); err != nil {
		t.Fatal(err)
	}
	if _, err := doc.Commit("seed"); err != nil {
		t.Fatal(err)
	}
	observerCalls := 0
	doc.OnChange(func([]Patch) { observerCalls++ })

	other, err := NewActorID()
	if err != nil {
		t.Fatal(err)
	}
	change := Change{
		ActorID: other.String(),
		Seq:     1,
		Ops: []Op{
			{
				ID:     OpID{Counter: 1, Actor: other.String()},
				Action: "increment",
				Obj:    Root,
				Prop:   "count",
				Value:  CounterValue(5),
			},
			{
				ID: OpID{Counter: 2, Actor: other.String()}, Action: "put", Obj: Root, Prop: "tmp", Value: MapValue(ObjID("new-map")),
			}, {
				ID: OpID{Counter: 3, Actor: other.String()}, Action: "put", Obj: ObjID("new-map"), Prop: "a", Value: StringValue("b"),
			}, {
				ID:     OpID{Counter: 4, Actor: other.String()},
				Action: "put",
				Obj:    ObjID("missing-object"),
				Prop:   "x",
				Value:  StringValue("y"),
			},
		},
	}
	chunk, hash, err := EncodeChangeChunk(change)
	if err != nil {
		t.Fatal(err)
	}
	change.Hash = hash
	msg, err := crdtsync.EncodeMessage(crdtsync.Message{
		Version: crdtsync.MessageTypeV1,
		Heads:   [][32]byte{hash},
		Changes: [][]byte{chunk},
	})
	if err != nil {
		t.Fatal(err)
	}
	headsBefore := len(doc.changes)
	state := crdtsync.NewState()
	for attempt := 0; attempt < 2; attempt++ {
		if err := doc.ReceiveSyncMessage(state, msg); err == nil {
			t.Fatal("expected rejected change to error")
		}
		v, _, err := doc.Get(Root, "count")
		if err != nil {
			t.Fatal(err)
		}
		if v.Counter != 10 {
			t.Fatalf("attempt %d: counter = %d, want unchanged 10", attempt, v.Counter)
		}
		if _, ok := doc.objects[ObjID("new-map")]; ok {
			t.Fatal("rejected change left its child map behind")
		}
		if len(doc.changes) != headsBefore {
			t.Fatalf("attempt %d: rejected change was indexed", attempt)
		}
	}
	if observerCalls != 0 {
		t.Fatalf("rejected change notified observers %d times", observerCalls)
	}
}
