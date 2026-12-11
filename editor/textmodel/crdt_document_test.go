package textmodel

import (
	"sync"
	"testing"
	"time"
)

type testOpSource struct {
	local  []Operation
	remote func(Operation)
}

func (s *testOpSource) ApplyLocal(operation Operation) { s.local = append(s.local, operation) }
func (s *testOpSource) SubscribeRemote(remote func(Operation)) func() {
	s.remote = remote
	return func() { s.remote = nil }
}

func TestCRDTDocumentAppliesRemoteOpsWithoutEchoAndMapsPositions(t *testing.T) {
	source := &testOpSource{}
	document := NewCRDTDocument("hello world", source)
	defer document.Close()
	var changes []DocumentChange
	document.Subscribe(func(change DocumentChange) { changes = append(changes, change) })

	document.Insert(Position{Line: 0, Col: 5}, "!")
	if len(source.local) != 1 || document.Version() != 1 {
		t.Fatalf("local=%d version=%d", len(source.local), document.Version())
	}
	source.remote(Operation{Kind: OpReplace, Range: Range{Start: Position{0, 7}, End: Position{0, 12}}, Content: []byte("gophers"), Actor: "agent"})
	if len(source.local) != 1 {
		t.Fatal("remote operation echoed through local source")
	}
	if document.Content() != "hello! gophers" || document.Version() != 2 || !changes[1].Remote {
		t.Fatalf("content=%q version=%d changes=%+v", document.Content(), document.Version(), changes)
	}
	if mapped := changes[1].MapPosition(Position{Line: 0, Col: 12}); mapped != (Position{Line: 0, Col: 14}) {
		t.Fatalf("mapped end = %+v", mapped)
	}
}

func TestCRDTDocumentVersionMonotonicAcrossInterleavedSources(t *testing.T) {
	source := &testOpSource{}
	document := NewCRDTDocument("", source)
	versions := []int{}
	document.Subscribe(func(change DocumentChange) { versions = append(versions, change.Version) })
	document.Insert(Position{}, "a")
	source.remote(Operation{Kind: OpInsert, Range: Range{Start: Position{0, 1}, End: Position{0, 1}}, Content: []byte("b")})
	document.Replace(Range{Start: Position{0, 0}, End: Position{0, 1}}, "A")
	for index, version := range versions {
		if version != index+1 {
			t.Fatalf("versions = %v", versions)
		}
	}
}

type blockingOpSource struct {
	entered  chan struct{}
	release  chan struct{}
	once     sync.Once
	mu       sync.Mutex
	recorded []string
}

func (s *blockingOpSource) ApplyLocal(operation Operation) {
	s.once.Do(func() { close(s.entered) })
	<-s.release
	s.mu.Lock()
	s.recorded = append(s.recorded, string(operation.Content))
	s.mu.Unlock()
}
func (s *blockingOpSource) SubscribeRemote(func(Operation)) func() { return func() {} }

func TestCRDTDocumentDeliversExternalOpsInCommitOrder(t *testing.T) {
	source := &blockingOpSource{entered: make(chan struct{}), release: make(chan struct{})}
	document := NewCRDTDocument("", source)
	defer document.Close()
	var mu sync.Mutex
	var versions []int
	document.Subscribe(func(change DocumentChange) {
		mu.Lock()
		versions = append(versions, change.Version)
		mu.Unlock()
	})
	doneA := make(chan struct{})
	go func() { document.Insert(Position{Line: 0, Col: 0}, "A"); close(doneA) }()
	<-source.entered
	doneB := make(chan struct{})
	go func() { document.Insert(Position{Line: 0, Col: 1}, "B"); close(doneB) }()
	// Give B time to commit while A's delivery is paused, then release A.
	time.Sleep(100 * time.Millisecond)
	close(source.release)
	<-doneA
	<-doneB
	if got := document.Content(); got != "AB" {
		t.Fatalf("content = %q, want AB", got)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		source.mu.Lock()
		recorded := append([]string(nil), source.recorded...)
		source.mu.Unlock()
		mu.Lock()
		vs := append([]int(nil), versions...)
		mu.Unlock()
		if len(recorded) == 2 && len(vs) == 2 {
			if recorded[0] != "A" || recorded[1] != "B" {
				t.Fatalf("external order = %v, want [A B]", recorded)
			}
			if vs[0] != 1 || vs[1] != 2 {
				t.Fatalf("listener versions = %v, want [1 2]", vs)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timeout: recorded=%v versions=%v content=%q", recorded, vs, document.Content())
		}
		time.Sleep(5 * time.Millisecond)
	}
}
