package async

import (
	"context"
	"sync"
	"testing"
	"time"

	"m31labs.dev/gosx/game/navmesh"
)

func asyncRebuildTestMesh() *navmesh.NavMesh {
	mesh := &navmesh.NavMesh{
		Verts: []navmesh.Vec3{
			{X: 0, Z: 0},
			{X: 20, Z: 0},
			{X: 20, Z: 20},
			{X: 0, Z: 20},
		},
		Polys: []navmesh.Poly{{Verts: []int32{0, 1, 2, 3}, Area: 1, Flags: 1, MinClearanceHeight: 3}},
	}
	mesh.RecomputeBoundsAndAdjacency()
	mesh.BuildBVH()
	return mesh
}

func asyncRebuildTestObstacle(x, z float64) navmesh.Obstacle {
	return navmesh.Obstacle{
		Kind:        navmesh.ObstacleBox,
		Center:      navmesh.Vec3{X: x, Y: 0.5, Z: z},
		HalfExtents: navmesh.Vec3{X: 1.25, Y: 1, Z: 1.5},
	}
}

func waitAsyncRebuild(t *testing.T, rebuilder *AsyncObstacleRebuilder) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rebuilder.Wait(ctx); err != nil {
		t.Fatalf("wait for async obstacle rebuild: %v", err)
	}
}

func TestAsyncObstacleRebuilderPublishesRevisionedSnapshots(t *testing.T) {
	base := asyncRebuildTestMesh()
	rebuilder := NewAsyncObstacleRebuilder(base)
	defer rebuilder.Close()
	synchronous := navmesh.NewDynamicNavMesh(base)

	initial := rebuilder.Snapshot()
	if initial.Revision != 0 || initial.Mesh == nil {
		t.Fatalf("unexpected initial snapshot: revision=%d mesh=%v", initial.Revision, initial.Mesh)
	}

	obstacle := asyncRebuildTestObstacle(10, 10)
	id := rebuilder.AddObstacle(obstacle)
	if id == 0 {
		t.Fatal("expected obstacle to be queued")
	}
	obstacle.ID = id
	synchronous.AddObstacle(obstacle)
	waitAsyncRebuild(t, rebuilder)
	checkAsyncSnapshotMatches(t, rebuilder.Snapshot(), 1, synchronous)

	moved := asyncRebuildTestObstacle(14, 10)
	if !rebuilder.UpdateObstacle(id, moved) {
		t.Fatal("expected obstacle update to be queued")
	}
	synchronous.UpdateObstacle(id, moved)
	waitAsyncRebuild(t, rebuilder)
	checkAsyncSnapshotMatches(t, rebuilder.Snapshot(), 2, synchronous)

	if !rebuilder.RemoveObstacle(id) {
		t.Fatal("expected obstacle removal to be queued")
	}
	synchronous.RemoveObstacle(id)
	waitAsyncRebuild(t, rebuilder)
	checkAsyncSnapshotMatches(t, rebuilder.Snapshot(), 3, synchronous)
	if rebuilder.UpdateObstacle(id, moved) || rebuilder.RemoveObstacle(id) {
		t.Fatal("removed obstacle should not accept further updates")
	}
}

func checkAsyncSnapshotMatches(t *testing.T, snapshot AsyncObstacleSnapshot, revision uint64, synchronous *navmesh.DynamicNavMesh) {
	t.Helper()
	if snapshot.Revision != revision {
		t.Fatalf("snapshot revision = %d, want %d", snapshot.Revision, revision)
	}
	if snapshot.DynamicRevision != synchronous.Revision() {
		t.Fatalf("snapshot dynamic revision = %d, want %d", snapshot.DynamicRevision, synchronous.Revision())
	}
	if snapshot.Mesh == nil || snapshot.Mesh.Digest() != synchronous.Mesh().Digest() {
		t.Fatalf("snapshot mesh does not match dynamic revision %d", snapshot.DynamicRevision)
	}
}

func TestAsyncObstacleRebuilderSnapshotsAreRaceSafeAndCoherent(t *testing.T) {
	base := asyncRebuildTestMesh()
	rebuilder := NewAsyncObstacleRebuilder(base)
	defer rebuilder.Close()

	const updates = 24
	obstacles := make([]navmesh.Obstacle, updates+1)
	obstacles[0] = asyncRebuildTestObstacle(8, 8)
	for i := 1; i < len(obstacles); i++ {
		obstacles[i] = asyncRebuildTestObstacle(3+float64(i%13), 4+float64((i*3)%13))
	}

	synchronous := navmesh.NewDynamicNavMesh(base)
	initialDigest := synchronous.Mesh().Digest()
	id := rebuilder.AddObstacle(obstacles[0])
	if id == 0 {
		t.Fatal("expected obstacle to be queued")
	}
	obstacles[0].ID = id
	synchronous.AddObstacle(obstacles[0])
	wantDigest := map[uint64]uint64{
		0: initialDigest,
		1: synchronous.Mesh().Digest(),
	}
	for i := 1; i < len(obstacles); i++ {
		obstacles[i].ID = id
		if !synchronous.UpdateObstacle(id, obstacles[i]) {
			t.Fatalf("synchronous update %d failed", i)
		}
		wantDigest[uint64(i+1)] = synchronous.Mesh().Digest()
	}

	stopReaders := make(chan struct{})
	readerErrors := make(chan string, 4)
	var readers sync.WaitGroup
	for i := 0; i < cap(readerErrors); i++ {
		readers.Add(1)
		go func() {
			defer readers.Done()
			var lastRevision uint64
			for {
				select {
				case <-stopReaders:
					return
				default:
				}
				snapshot := rebuilder.Snapshot()
				if snapshot.Revision < lastRevision {
					readerErrors <- "snapshot revision moved backwards"
					return
				}
				lastRevision = snapshot.Revision
				want, ok := wantDigest[snapshot.Revision]
				if !ok || snapshot.Mesh == nil || snapshot.Mesh.Digest() != want {
					readerErrors <- "snapshot mesh and revision were not coherent"
					return
				}
			}
		}()
	}

	for i := 1; i < len(obstacles); i++ {
		if !rebuilder.UpdateObstacle(id, obstacles[i]) {
			t.Fatalf("async update %d was rejected", i)
		}
	}
	waitAsyncRebuild(t, rebuilder)
	close(stopReaders)
	readers.Wait()
	close(readerErrors)
	for err := range readerErrors {
		t.Error(err)
	}

	final := rebuilder.Snapshot()
	if final.Revision != updates+1 || final.Mesh.Digest() != synchronous.Mesh().Digest() {
		t.Fatalf("final async snapshot revision=%d digest=%d, want revision=%d digest=%d", final.Revision, final.Mesh.Digest(), updates+1, synchronous.Mesh().Digest())
	}
}

func TestAsyncObstacleRebuilderCloseDrainsQueuedWork(t *testing.T) {
	rebuilder := NewAsyncObstacleRebuilder(asyncRebuildTestMesh())
	for i := 0; i < 5; i++ {
		if rebuilder.AddObstacle(asyncRebuildTestObstacle(3+float64(i*3), 5)) == 0 {
			t.Fatalf("obstacle %d was rejected", i)
		}
	}
	rebuilder.Close()
	if got := rebuilder.Revision(); got != 5 {
		t.Fatalf("published revision after close = %d, want 5", got)
	}
	if rebuilder.AddObstacle(asyncRebuildTestObstacle(10, 10)) != 0 {
		t.Fatal("closed rebuilder accepted a new obstacle")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := rebuilder.Wait(ctx); err != nil {
		t.Fatalf("wait after close: %v", err)
	}
}
