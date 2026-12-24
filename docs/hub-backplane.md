# Hubs across several servers

Run the same app on two servers, give each hub a backplane, and a broadcast on
one reaches the browsers connected to the other.

```go
import (
    "m31labs.dev/gosx/hub"
    hubredis "m31labs.dev/gosx/hub/redis"
)

h := hub.New("lobby") // hubs with one name form one cluster
h.Latch("status")
h.SyncDoc("board", doc)
h.RegisterFilter("team", func(c *hub.Client, args json.RawMessage) bool {
    var team string
    _ = json.Unmarshal(args, &team)
    got, _ := c.Metadata("team")
    return got == team
})
backplane := hubredis.New(redisClient, hubredis.Options{Prefix: "app:prod"})
if err := h.UseBackplane(backplane, hub.BackplaneOptions{}); err != nil {
    log.Fatal(err)
}
```

Call `UseBackplane` once, before the hub serves, after `Latch`, `SyncDoc`,
`RegisterFilter` and your initial `SetState` calls. `hub.NewMemoryBackplane()`
connects hubs inside one process, which is useful in tests. Without a backplane
a hub works as it always has.

## What crosses servers

These span all nodes: `Broadcast`, `BroadcastBinary`, `BroadcastFilter`,
`Send` to a client ID, latched topics, `SetState`, `Presence().List()` and
`Count()`, and `SyncDoc` documents. `BroadcastBinary` returns the number of
this node's clients that accepted the frame. Event handlers run on the node the
client is connected to.

### What stays on one server

| This stays local | It reaches | Across servers, use |
| --- | --- | --- |
| `BroadcastBinarySnapshot` | this node's clients | Call it on every node, each feeding its own clients from state the node already has. To relay the bytes instead, use `BroadcastBinary`, which queues every frame and does not replace a pending one. |
| `OfferBinarySnapshot`, `OfferBinarySnapshotSupplemental` | a client of this node; `false` for any other | Call it on the node that holds the client. |
| `SendBinary` | a client of this node; `false` for any other | Call it on the node that holds the client, or `Send` with the bytes as data (they arrive as base64 text). |
| `BroadcastWhere` | this node's clients (a Go function cannot travel) | `RegisterFilter` on every node, then `BroadcastFilter`. |
| `Disconnect`, `DisconnectWithCode` | a client of this node; `false` for any other | A Redis channel of your own: see below. |
| `ClientCount()`, `MaxClients`, `DropStats()` | this node | `Presence().Count()` counts all nodes. There is no cluster-wide limit or drop total. |

Server code cannot receive a hub's broadcasts, so to act on every server, such
as removing a client wherever it is, use a channel of your own:

```go
kicks := redisClient.Subscribe(ctx, "app:kick") // on every server
go func() {
    for m := range kicks.Channel() {
        h.Disconnect(m.Payload, "removed")
    }
}()

redisClient.Publish(ctx, "app:kick", clientID) // from any server
```

`Presence().List()` entries from other nodes have `Node` set, which tells you
whether a client is local.

## Latched messages and state

A client that joins any node, including a node started later, gets the latched
message. Concurrent writes resolve to the newest one, ordered by each node's
clock, so keep the servers' clocks synchronized.

**A latched topic can lose messages once a second server publishes to it.**
When two servers broadcast on it at about the same moment, each client of the
server with the newer message never gets the older one. Latch a topic only if
the newest message is all that matters, such as a status. Do not latch chat or
a log.

A state value must encode as JSON to reach other nodes. Where it was set you
read back your Go value; elsewhere you read decoded JSON (numbers are
`float64`). `GetStateInto` handles both:

```go
var round int
h.GetStateInto("round", &round)
```

Values set before `UseBackplane` are defaults: a value already in the cluster
replaces them, and they are written only if the cluster has none.

With Redis, latched messages and state stay for `hubredis.Options.Retention`
(default 24 h) after the last server of that hub name stops. Until then, a new
hub with the same name starts with them. A negative `Retention` keeps them for
ever; if you name hubs after matches or documents, Redis then grows with every
one, and you have to delete the keys yourself.

## Presence

Each node holds a lease on its own clients and renews it every third of
`PresenceTTL` (default 15 s). If a node dies, its clients leave `Presence`
when the lease runs out. `Hub.Close` removes them at once.

`SetPresenceMeta` attaches display data that every node sees,
`OnPresenceChange` reports presence changes made elsewhere, and `OnStateChange`
reports state set elsewhere. `hub/presence` uses all three:

- Each node sends presence and revision events to its own clients, built from
  its own list.
- Clients on other nodes get the presence event without `actor` and the focus
  field. Each collaborator's focus is still in the list.

## CRDT documents

Nodes relay changes as they happen and compare documents every third of
`PresenceTTL` using the ordinary sync messages, so a lost message is repaired.

- Start every node from the same document structure. Two nodes that each create
  their own map or list under one key make two objects, and one wins. Load the
  same saved bytes, or create the structure on one node only.
- `UseBackplane` and `SyncDoc` give the document a new actor ID on each server,
  because two writers with one actor drop each other's edits. Edit the document
  only after both calls; pending edits are committed by them.
- The node a client is connected to authorizes its changes. Other nodes accept
  them without running the authorizers again.
- A node cannot receive history that the others removed with `CompactHistory`.
- Large histories cross in parts of about 1 MiB. One change over 8 MiB cannot
  be split: it stays on its node, as do the changes that depend on it. The node
  logs it and counts it in `Dropped`.

## When the backplane is down

Local delivery continues. `Broadcast` never waits for the network: it queues up
to 1024 envelopes, and `BackplaneStatus().Dropped` counts the ones lost.
Other nodes miss those broadcasts. When the link returns, latched messages,
state, presence and documents are reconciled.

Watch the link through an observer that also implements
`hub.BackplaneObserver`:

```go
func (m *metrics) BackplaneChanged(h *hub.Hub, s hub.BackplaneStatus) {
    m.degraded.Set(h.Name(), s.Degraded)
}
```

A panic in a filter, a document hook or an authorizer while a node handles a
message from another node is recovered and logged. That message is dropped.

## Redis settings

- `hubredis.New` makes a `*redis.Client` honour the hub's `Timeout` (default
  2 s). With a cluster or ring client, create it with
  `ContextTimeoutEnabled: true` yourself.
- Redis disconnects a subscriber whose pending output passes
  `client-output-buffer-limit pubsub` (default: 32 MB, or 8 MB for 60 s),
  and the messages waiting for it are lost. A payload travels as base64 inside
  JSON, a third larger than it is. Raise the limit if your hubs send many
  messages of tens of kilobytes at high rates.
- A subscription that stops answering is replaced after about 6 s.
- Payloads over 256 KiB are stored under a key for 2 minutes, and only the key
  name is published. Allow for that memory when large documents sync.

## What a Redis outage looks like

Measured with two servers, default options and Redis 6, on one machine: a 5 s
freeze (`docker pause`), and a restart without persistence that was down for
under 1 s and lost all data. Treat the times as one observation, not a promise.

### Hubs

| | 5 s freeze | Restart, data lost |
| --- | --- | --- |
| Messages from a client's own server | all arrive | all arrive |
| Messages from the other server | none during the freeze; then some arrive late and the rest are lost (one direction lost 21 of 65, the other none) | those sent during the restart are lost |
| Latched topics, state, presence, documents | correct within 0.1 s of Redis returning | correct within 0.4 s |

No local broadcast waited for Redis. A client that joins during an outage gets
the latched messages its server already holds, which may be out of date. Its
server reports `Degraded`.

A publish that takes longer than `Timeout` fails, and the messages queued
behind it are dropped. `BackplaneStatus().Dropped` counts them, though a publish
that timed out can still arrive. After `PresenceTTL` (15 s) of outage, the other
server's clients leave `Presence` until the link returns.

### Rooms

While Redis is frozen:

| A player | Sees |
| --- | --- |
| already in a room | the room stays open |
| joins or watches, by code, on the room's own server | joins at once |
| joins or resumes through another server | after about 1 s, close 1013 "try again later"; `netsync` retries, and the seat is kept |
| quick-matches into another server's room, or creates a room | after about 2 s, close 1013; `netsync` retries, then goes offline |
| opens the lobby | an answer in 0.2 s without other servers' rooms |

Other servers found the room again as soon as Redis returned. After a restart
that loses data, including one from an older snapshot, the owner takes its
lease back at its next renewal, unless another server has taken the code. It
can be up to a third of `OwnershipLeaseTTL` (10 s by default; 9.4 s measured)
before other servers find the room. Until then they answer 4004 for its code
and quick match opens a new room. A freeze longer than the lease ends the room.

## Limits

- Redis pub/sub delivers at most once. Plain broadcasts are not replayed.
- A latched topic drops the older of two simultaneous messages (see above).
- Every node receives every envelope of its hubs, including `Send` envelopes
  for clients on other nodes.
- Give the Redis client access only to trusted servers: a node applies whatever
  arrives on the channel.
