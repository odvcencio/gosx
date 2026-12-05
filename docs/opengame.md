# OpenGame adapter

`m31labs.dev/gosx/platform/opengame` lets a Go WebAssembly game run on
[OpenGame](https://opengame.io) without writing JavaScript. It covers what the
platform asks of every game: say when the game is playable, stop when the page
pauses it, go silent when the page mutes it, show the player's name, ask for
fullscreen, and send analytics events.

## Opt in

Require the feature where the page is built. A page that does not require it
loads nothing.

```go
if err := rt.RequireFeature(opengame.Feature); err != nil {
	panic(err)
}
```

The runtime then loads a small chunk, `opengame`. Inside an OpenGame frame that
chunk loads a second one, `opengame-sdk`, which is the vendored
`@opengamehq/sdk` (`client/js/vendor/opengame-sdk.js`, version 0.5.1,
Apache-2.0). It comes from the game's own files, never from a CDN. A page
outside a frame never fetches it.

## Use it from Go

```go
opengame.Init()                       // at engine start, before the heavy loads; returns at once
opengame.OnPause(func(paused bool) {  // stop the simulation, clocks, timers and audio; do not replay the pause on resume
})
opengame.OnHostMute(func(muted bool) { // silence all audio
})
opengame.OnPlayerChange(func(p opengame.Player) {
	// p.Handle is the name the player chose; empty for a guest. Fill name
	// fields from it until the player edits one.
})
opengame.Ready()                      // once, on the first frame the player can act in
opengame.RequestFullscreen()          // from a click or key press; false outside OpenGame
opengame.Track("wave_cleared", map[string]any{"level": 3})
```

`CurrentEnv()` reports `Embedded`, `Connected` and `Preview`. `Paused()`,
`HostMuted()` and `CurrentPlayer()` read the current state, for code that
subscribed after an event.

## Rules the adapter keeps

1. Nothing waits on the platform. Every call returns at once; answers come
   through the callbacks.
2. Outside OpenGame (a native build, a browser tab, a page that did not opt in)
   every call does nothing, and the game is never held paused or muted.
3. `Ready` reaches the platform once, however often it is called.
4. Inside a frame, `HostMuted` is true until the SDK's init settles, because the
   SDK reports "not muted" until the page first says otherwise. Start audio only
   after `HostMuted` is false.
5. `Track` checks the SDK's limits before sending: names are lowercase letters,
   digits and underscores (48 characters at most); properties are `level`,
   `mode`, `difficulty`, `score`, `duration_ms`, `result`, `step`, `board`,
   `fps`, `heap_mb` and `sample_rate`; an event is 1,024 bytes at most; the
   adapter allows 600 events a minute. The platform measures plays and play
   time itself.

A game that keeps its own fullscreen control should call
`RequestFullscreen` when `Active()` is true and skip its own request.
The OpenGame frame cannot take fullscreen itself.

## Keys and the wheel

The frame's page scrolls when the game leaves an arrow, Space or a wheel turn
uncancelled. `actions.BrowserConfig.PreventDefault` cancels keys the game uses.
`actions.BrowserConfig.PreventWheel` makes the wheel listener active and cancels
the turns the game uses. Release held keys on `blur` and when the tab hides;
`actions.Attach` does both.

## Local check

`opengame dev` serves a local export with a stand-in for the platform; add
`?og-dev-player=signed-in` to see a signed-in player. `opengame check . --json`
checks the export.
