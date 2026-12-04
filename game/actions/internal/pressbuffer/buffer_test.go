package pressbuffer

import (
	"testing"
	"time"
)

func TestAgeAndConsume(t *testing.T) {
	b := New(20 * time.Millisecond)
	b.Tick()
	b.Press("a")
	for age := 0; age < 5; age++ {
		if age > 0 {
			b.Tick()
		}
		if b.Buffered("a", 50*time.Millisecond) != (age < 3) {
			t.Fatal("age", age)
		}
	}
	b.Consume("a")
	if b.BufferedTicks("a", 100) {
		t.Fatal("consume")
	}
	b.Press("a")
	if !b.BufferedTicks("a", 1) {
		t.Fatal("rearm")
	}
	b.Clear()
	if b.BufferedTicks("a", 1) {
		t.Fatal("clear")
	}
	if b.Buffered("missing", -1) {
		t.Fatal("negative window")
	}
	defer func() {
		if recover() == nil {
			t.Fatal("zero step accepted")
		}
	}()
	New(0)
}
