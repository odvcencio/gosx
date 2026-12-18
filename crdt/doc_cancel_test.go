package crdt

import "testing"

func TestOnChangeHandleUnsubscribeAndReentrant(t *testing.T) {
	doc := NewDoc()
	calls := 0
	var unsubscribe func()
	unsubscribe = doc.OnChangeHandle(func([]Patch) {
		calls++
		unsubscribe()
	})
	if err := doc.Put(Root, "x", StringValue("1")); err != nil {
		t.Fatal(err)
	}
	if _, err := doc.Commit("first"); err != nil {
		t.Fatal(err)
	}
	if err := doc.Put(Root, "x", StringValue("2")); err != nil {
		t.Fatal(err)
	}
	if _, err := doc.Commit("second"); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("callback calls = %d, want 1", calls)
	}
}
