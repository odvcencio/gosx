// Package async runs dirty-region navmesh rebuilds asynchronously off the simulation step.
package async

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"

	"m31labs.dev/gosx/game/navmesh"
)

// ErrAsyncObstacleRebuilderClosed is returned when a requested revision can no
// longer be published because the rebuilder has stopped.
var ErrAsyncObstacleRebuilderClosed = errors.New("async obstacle rebuilder is closed")

// AsyncObstacleSnapshot is one immutable, internally consistent publication of
// an obstacle-updated navmesh. Revision is the async request sequence number;
// DynamicRevision is the underlying navmesh.DynamicNavMesh revision. Treat Mesh as
// read-only: future publications replace the snapshot rather than mutating it.
type AsyncObstacleSnapshot struct {
	Revision        uint64
	DynamicRevision uint64
	Mesh            *navmesh.NavMesh
}

type asyncObstacleCommandKind uint8

const (
	asyncObstacleAdd asyncObstacleCommandKind = iota
	asyncObstacleUpdate
	asyncObstacleRemove
)

type asyncObstacleCommand struct {
	kind     asyncObstacleCommandKind
	revision uint64
	id       uint64
	obstacle navmesh.Obstacle
}

// AsyncObstacleRebuilder applies obstacle changes on a dedicated worker and
// atomically publishes immutable mesh snapshots. navmesh.Obstacle methods only enqueue
// work; call Wait to wait for all changes submitted before it.
type AsyncObstacleRebuilder struct {
	mu          sync.Mutex
	cond        *sync.Cond
	queue       []asyncObstacleCommand
	queueHead   int
	closed      bool
	stopped     bool
	changed     chan struct{}
	workerDone  chan struct{}
	nextID      uint64
	obstacleIDs map[uint64]struct{}
	submitted   uint64

	dynamic   *navmesh.DynamicNavMesh // accessed only by the worker after construction
	published atomic.Pointer[AsyncObstacleSnapshot]
}

// NewAsyncObstacleRebuilder starts a background obstacle-rebuild worker.
func NewAsyncObstacleRebuilder(base *navmesh.NavMesh) *AsyncObstacleRebuilder {
	dynamic := navmesh.NewDynamicNavMesh(base)
	r := &AsyncObstacleRebuilder{
		changed:     make(chan struct{}),
		workerDone:  make(chan struct{}),
		nextID:      1,
		obstacleIDs: make(map[uint64]struct{}),
		dynamic:     dynamic,
	}
	r.cond = sync.NewCond(&r.mu)
	r.published.Store(&AsyncObstacleSnapshot{
		DynamicRevision: dynamic.Revision(),
		Mesh:            dynamic.Mesh().Clone(),
	})
	go r.run()
	return r
}

// AddObstacle queues an obstacle addition and returns its assigned ID, or zero
// when the rebuilder is closed or the requested ID is already registered.
func (r *AsyncObstacleRebuilder) AddObstacle(obs navmesh.Obstacle) uint64 {
	if r == nil {
		return 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return 0
	}

	id := obs.ID
	if id == 0 {
		id = r.nextAvailableIDLocked()
		if id == 0 {
			return 0
		}
	} else {
		if _, exists := r.obstacleIDs[id]; exists {
			return 0
		}
		if id >= r.nextID {
			if id == ^uint64(0) {
				r.nextID = 0
			} else {
				r.nextID = id + 1
			}
		}
	}
	obs.ID = id
	r.obstacleIDs[id] = struct{}{}
	r.enqueueLocked(asyncObstacleCommand{kind: asyncObstacleAdd, id: id, obstacle: obs})
	return id
}

// UpdateObstacle queues an update for a registered or previously queued
// obstacle. It reports whether the update was accepted, not whether rebuilding
// has completed.
func (r *AsyncObstacleRebuilder) UpdateObstacle(id uint64, obs navmesh.Obstacle) bool {
	if r == nil || id == 0 {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return false
	}
	if _, exists := r.obstacleIDs[id]; !exists {
		return false
	}
	obs.ID = id
	r.enqueueLocked(asyncObstacleCommand{kind: asyncObstacleUpdate, id: id, obstacle: obs})
	return true
}

// RemoveObstacle queues removal of a registered or previously queued obstacle.
// It reports whether the removal was accepted, not whether rebuilding has
// completed.
func (r *AsyncObstacleRebuilder) RemoveObstacle(id uint64) bool {
	if r == nil || id == 0 {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return false
	}
	if _, exists := r.obstacleIDs[id]; !exists {
		return false
	}
	delete(r.obstacleIDs, id)
	r.enqueueLocked(asyncObstacleCommand{kind: asyncObstacleRemove, id: id})
	return true
}

// Snapshot returns the latest atomically published mesh and its revisions.
// Mesh is shared with other readers and must not be mutated by the caller.
func (r *AsyncObstacleRebuilder) Snapshot() AsyncObstacleSnapshot {
	if r == nil {
		return AsyncObstacleSnapshot{}
	}
	snapshot := r.published.Load()
	if snapshot == nil {
		return AsyncObstacleSnapshot{}
	}
	return *snapshot
}

// Mesh returns the mesh in the latest published snapshot. Treat it as
// read-only; use Snapshot when the matching revision is also needed.
func (r *AsyncObstacleRebuilder) Mesh() *navmesh.NavMesh {
	return r.Snapshot().Mesh
}

// Revision returns the async request sequence of the latest published snapshot.
func (r *AsyncObstacleRebuilder) Revision() uint64 {
	return r.Snapshot().Revision
}

// Wait blocks until all obstacle changes queued before this call have been
// published, or until ctx is canceled.
func (r *AsyncObstacleRebuilder) Wait(ctx context.Context) error {
	if r == nil {
		return ErrAsyncObstacleRebuilderClosed
	}
	r.mu.Lock()
	target := r.submitted
	r.mu.Unlock()
	return r.WaitForRevision(ctx, target)
}

// WaitForRevision waits until the requested async request sequence has been
// published. A future revision may be awaited while the rebuilder remains open.
func (r *AsyncObstacleRebuilder) WaitForRevision(ctx context.Context, revision uint64) error {
	if r == nil {
		return ErrAsyncObstacleRebuilderClosed
	}
	for {
		r.mu.Lock()
		if snapshot := r.published.Load(); snapshot != nil && snapshot.Revision >= revision {
			r.mu.Unlock()
			return nil
		}
		if r.stopped {
			r.mu.Unlock()
			return ErrAsyncObstacleRebuilderClosed
		}
		changed := r.changed
		r.mu.Unlock()

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-changed:
		}
	}
}

// Close rejects future obstacle changes, drains queued work, publishes the final
// snapshot, and waits for the worker to stop. It is safe to call repeatedly.
func (r *AsyncObstacleRebuilder) Close() {
	if r == nil {
		return
	}
	r.mu.Lock()
	if !r.closed {
		r.closed = true
		r.cond.Broadcast()
	}
	r.mu.Unlock()
	<-r.workerDone
}

func (r *AsyncObstacleRebuilder) nextAvailableIDLocked() uint64 {
	id := r.nextID
	for id != 0 {
		if _, exists := r.obstacleIDs[id]; !exists {
			if id == ^uint64(0) {
				r.nextID = 0
			} else {
				r.nextID = id + 1
			}
			return id
		}
		id++
	}
	return 0
}

func (r *AsyncObstacleRebuilder) enqueueLocked(command asyncObstacleCommand) {
	r.submitted++
	command.revision = r.submitted
	r.queue = append(r.queue, command)
	r.cond.Signal()
}

func (r *AsyncObstacleRebuilder) run() {
	defer close(r.workerDone)
	for {
		r.mu.Lock()
		for r.queueHead == len(r.queue) && !r.closed {
			r.cond.Wait()
		}
		if r.queueHead == len(r.queue) && r.closed {
			r.stopped = true
			close(r.changed)
			r.mu.Unlock()
			return
		}
		command := r.queue[r.queueHead]
		r.queue[r.queueHead] = asyncObstacleCommand{}
		r.queueHead++
		if r.queueHead == len(r.queue) {
			r.queue = nil
			r.queueHead = 0
		}
		r.mu.Unlock()

		switch command.kind {
		case asyncObstacleAdd:
			r.dynamic.AddObstacle(command.obstacle)
		case asyncObstacleUpdate:
			r.dynamic.UpdateObstacle(command.id, command.obstacle)
		case asyncObstacleRemove:
			r.dynamic.RemoveObstacle(command.id)
		}
		snapshot := &AsyncObstacleSnapshot{
			Revision:        command.revision,
			DynamicRevision: r.dynamic.Revision(),
			Mesh:            r.dynamic.Mesh().Clone(),
		}

		r.mu.Lock()
		r.published.Store(snapshot)
		close(r.changed)
		r.changed = make(chan struct{})
		r.mu.Unlock()
	}
}
