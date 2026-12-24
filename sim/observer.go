package sim

import "m31labs.dev/gosx/internal/simevent"

// TickEvent describes one completed tick, including input drain, simulation,
// snapshot, replay, state serialization and broadcast encode/enqueue. StateBytes
// is measured before hub envelope encoding; Inputs counts drained players.
// Behind counts ticks still owed after this one; it is zero in the default
// configuration.
type TickEvent = simevent.TickEvent

// Observer runs synchronously after a tick, outside runner state locks. It must
// return promptly; its own work is excluded from Duration. There is one event
// per executed tick, even when the ticker drops deadlines during slow work.
type Observer = simevent.Observer
