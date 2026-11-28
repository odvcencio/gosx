package author

import (
	"fmt"
	"runtime"
	"testing"
)

// manyClips is the leg figure with n bend clips of different depths, so the
// audit has several clips to spread over workers.
func manyClips(t testing.TB, n int) (*Rig, AuditOptions) {
	t.Helper()
	sk, mesh := legRig(t)
	var clips []Clip
	for i := 0; i < n; i++ {
		c := bendClip(20 + float64(i)*9)
		c.Name = fmt.Sprintf("bend%02d", i)
		clips = append(clips, c)
	}
	opts := AuditOptions{Waist: [2]string{"", ""}, Legs: [2]string{"legl", "legr"},
		Bands: map[string]JointBand{"kneel": {Min: Vec3{-90, -10, -10}, Max: Vec3{5, 10, 10}}, "legl": {Min: Vec3{-5, -5, -5}, Max: Vec3{20, 5, 5}}}}
	r, _ := writeRead(t, &Model{Generator: "test", MeshName: "body", Skeleton: sk, Mesh: mesh, Clips: clips})
	return r, opts
}

// TestAuditParallelEqualsSerial: the report with several workers is the serial
// report exactly, field for field and in the same clip order, whatever the
// worker count (run it under -race).
func TestAuditParallelEqualsSerial(t *testing.T) {
	r, opts := manyClips(t, 13)
	want, err := auditWith(r, opts, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(want.Clips) != 13 || len(want.Clips[12].OutOfBand) == 0 {
		t.Fatalf("the fixture must exercise every clip and some band faults: %d clips", len(want.Clips))
	}
	golden := fmt.Sprintf("%#v", want)
	for _, workers := range []int{2, 3, 4, 13, 64} {
		got, err := auditWith(r, opts, workers)
		if err != nil {
			t.Fatal(err)
		}
		if s := fmt.Sprintf("%#v", got); s != golden {
			t.Fatalf("%d workers: the report differs from the serial one", workers)
		}
	}
	got, err := Audit(r, opts)
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprintf("%#v", got) != golden {
		t.Fatal("Audit (GOMAXPROCS workers) differs from the serial report")
	}
}

// TestAuditParallelKeepsClipOrder: the clips come back in the rig's order.
func TestAuditParallelKeepsClipOrder(t *testing.T) {
	r, opts := manyClips(t, 9)
	rep, err := auditWith(r, opts, 5)
	if err != nil {
		t.Fatal(err)
	}
	for i, c := range rep.Clips {
		if c.Name != r.Clips[i].Name {
			t.Fatalf("clip %d is %q, want %q", i, c.Name, r.Clips[i].Name)
		}
	}
}

func BenchmarkAudit(b *testing.B) {
	r, opts := manyClips(b, 24)
	for _, workers := range []int{1, runtime.GOMAXPROCS(0)} {
		b.Run(fmt.Sprintf("workers=%d", workers), func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				if _, err := auditWith(r, opts, workers); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
