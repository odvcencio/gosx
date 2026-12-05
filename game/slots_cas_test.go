package game

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"

	"m31labs.dev/gosx/game/storage"
)

// lockedBackend is storage that cannot be read at all, like a browser with
// local storage disabled.
type lockedBackend struct{ chaosBackend }

func (*lockedBackend) Read(string) (string, bool, error) {
	return "", false, storage.ErrStorageUnavailable
}

func TestSaveBytesIfSeqRefusesASaveThatChangedSinceLoad(t *testing.T) {
	s, _ := newSlots(newChaos())
	seq, err := s.SaveBytesIfSeq("career", 0, SaveAuto, "", []byte(`{"week":1}`))
	if err != nil || seq != 1 {
		t.Fatalf("first save: seq %d, %v", seq, err)
	}
	// Another tab saves on top of seq 1.
	if _, err := s.SaveBytesIfSeq("career", 1, SaveAuto, "", []byte(`{"week":2}`)); err != nil {
		t.Fatal(err)
	}
	// This tab still holds seq 1: its save must not land.
	if _, err := s.SaveBytesIfSeq("career", 1, SaveAuto, "", []byte(`{"week":9}`)); !errors.Is(err, ErrSaveConflict) {
		t.Fatalf("stale save: %v, want ErrSaveConflict", err)
	}
	raw, info, err := s.LoadBytes("career")
	if err != nil || string(raw) != `{"week":2}` || info.Seq != 2 {
		t.Fatalf("loaded %s seq %d (%v), want the other tab's week 2", raw, info.Seq, err)
	}
}

func TestUnreadableStorageIsAnErrorNotAnEmptySlot(t *testing.T) {
	s, _ := newSlots(&lockedBackend{chaosBackend: *newChaos()})
	if _, _, err := s.LoadBytes("career"); !errors.Is(err, ErrSaveUnreadable) || !errors.Is(err, storage.ErrStorageUnavailable) {
		t.Fatalf("load from locked storage: %v", err)
	}
	if err := s.SaveBytes("career", SaveAuto, "", []byte(`{}`)); !errors.Is(err, ErrSaveUnreadable) {
		t.Fatalf("save over unreadable storage: %v, want a refusal", err)
	}
}

type sharedSlotBackend struct {
	mu       sync.Mutex
	m        map[string]string
	failKeys map[string]error
}

func (b *sharedSlotBackend) Get(k string) (string, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	v, ok := b.m[k]
	return v, ok
}
func (b *sharedSlotBackend) Set(k, v string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	for substr, err := range b.failKeys {
		if strings.Contains(v, substr) {
			return err
		}
	}
	b.m[k] = v
	return nil
}
func (b *sharedSlotBackend) SwapIfMatch(_ context.Context, k, expectVal string, expectExists bool, newVal string) (string, bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	cur, ok := b.m[k]
	if ok != expectExists || (expectExists && cur != expectVal) {
		return cur, ok, storage.ErrConflict
	}
	for substr, err := range b.failKeys {
		if strings.Contains(newVal, substr) {
			return cur, ok, err
		}
	}
	b.m[k] = newVal
	return newVal, true, nil
}
func (b *sharedSlotBackend) Delete(k string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.m, k)
	return nil
}
func (b *sharedSlotBackend) Keys(prefix string, limit int) ([]string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []string
	for k := range b.m {
		if strings.HasPrefix(k, prefix) {
			out = append(out, k)
		}
	}
	return out, nil
}

func TestTwoTabIndexedDBStoresRejectStaleSlotSeqAndQuotaFailure(t *testing.T) {
	ctx := context.Background()
	shared := &sharedSlotBackend{
		m:        map[string]string{},
		failKeys: map[string]error{"quota-trip": errors.New("QuotaExceededError")},
	}
	tabA, err := storage.OpenIndexedDB(ctx, "dynasty-a", storage.IndexedDBOptions{Fallback: shared})
	if err != nil {
		t.Fatal(err)
	}
	defer tabA.Close()
	tabB, err := storage.OpenIndexedDB(ctx, "dynasty-b", storage.IndexedDBOptions{Fallback: shared})
	if err != nil {
		t.Fatal(err)
	}
	defer tabB.Close()

	slotsA := NewSlotStore(SlotConfig{Store: storage.New("if2112", tabA)})
	slotsB := NewSlotStore(SlotConfig{Store: storage.New("if2112", tabB)})

	seq, err := slotsA.SaveBytesIfSeq("dynasty", 0, SaveAuto, "w1", []byte(`{"week":1}`))
	if err != nil || seq != 1 {
		t.Fatalf("tabA initial save: seq=%d err=%v", seq, err)
	}

	// Tab B reads fresh from durable backing and writes seq 2.
	if _, infoB, err := slotsB.LoadBytes("dynasty"); err != nil || infoB.Seq != 1 {
		t.Fatalf("tabB LoadBytes: info=%+v err=%v", infoB, err)
	}
	seqB, err := slotsB.SaveBytesIfSeq("dynasty", 1, SaveAuto, "w2", []byte(`{"week":2}`))
	if err != nil || seqB != 2 {
		t.Fatalf("tabB save: seq=%d err=%v", seqB, err)
	}

	// Tab A still tries with stale seq=1; even though tab A's local cache was stale,
	// SlotStore reads fresh and commits via SwapIfMatch, returning ErrSaveConflict.
	if _, err := slotsA.SaveBytesIfSeq("dynasty", 1, SaveAuto, "stale", []byte(`{"week":9}`)); !errors.Is(err, ErrSaveConflict) {
		t.Fatalf("stale tabA save err = %v, want ErrSaveConflict", err)
	}

	// Verify tab B's seq 2 was untouched and quota error rejects cleanly.
	raw, info, err := slotsA.LoadBytes("dynasty")
	if err != nil || info.Seq != 2 || string(raw) != `{"week":2}` {
		t.Fatalf("after conflict LoadBytes = (%s, %+v, %v)", raw, info, err)
	}
	if _, err := slotsB.SaveBytesIfSeq("dynasty", 2, SaveAuto, "big", []byte(`{"msg":"quota-trip"}`)); err == nil {
		t.Fatal("expected quota failure to fail SaveBytesIfSeq cleanly")
	}
	raw2, info2, err := slotsA.LoadBytes("dynasty")
	if err != nil || info2.Seq != 2 || string(raw2) != `{"week":2}` {
		t.Fatalf("after quota fail LoadBytes = (%s, %+v, %v)", raw2, info2, err)
	}
}
