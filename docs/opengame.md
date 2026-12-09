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
`@opengamehq/sdk` (`client/js/vendor/opengame-sdk.ts`, version 0.5.1,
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
opengame.SubmitScore("rounds", 14, map[string]any{"mode": "coop"}, func(r opengame.Result) {
	// r.OK, or r.Error such as "board_unavailable"; the player keeps playing either way
})
opengame.UnlockAchievement("first_win", nil) // nil: the game does not need the answer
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

6. `SubmitScore` and `UnlockAchievement` need the board and the achievement
   declared in `opengame.json`. They check the SDK's shapes before sending: a
   board key is lowercase letters, digits and underscores starting with a
   letter; an achievement id may also hold hyphens and start with a digit; both
   are 48 characters at most. Score metadata may use `label`, `mode`, `level`
   and `character` (strings of 24 characters at most; `level` is a string here)
   and `duration_ms`, `accuracy` and `combo` (numbers), 384 bytes in all. A
   string's length is counted in UTF-16 code units, as the SDK counts it. The
   answer arrives in the callback as an `opengame.Result`, exactly once. A
   refusal is an ordinary answer: `unavailable` for a guest,
   `unavailable_in_preview` for an achievement in the owner's private preview,
   `board_unavailable` for a board that is not declared, `invalid_meta` for
   metadata text the SDK refuses, and `timeout` when 30 seconds pass with no
   answer. The call itself returns `ErrInvalidRequest`, `ErrUnavailable` (the
   page cannot talk to OpenGame) or `ErrRateLimited` (64 requests still
   unanswered) when nothing was sent. A request made inside OpenGame while the
   session is still opening is held and sent when it opens, so a game may
   unlock an achievement on its first frame. Every score is the game's own
   claim.

A game that keeps its own fullscreen control should call
`RequestFullscreen` when `Active()` is true and skip its own request.
The OpenGame frame cannot take fullscreen itself.

## Keys and the wheel

The frame's page scrolls when the game leaves an arrow, Space or a wheel turn
uncancelled. `actions.BrowserConfig.PreventDefault` cancels keys the game uses.
`actions.BrowserConfig.PreventWheel` makes the wheel listener active and cancels
the turns the game uses. Release held keys on `blur` and when the tab hides;
`actions.Attach` does both.

## Mouse look

A first-person game locks the pointer from the player's click:
`stage.RequestPointerLock()` on a `browser.Element`, inside an `On("click", …)`
listener. A refused request (a frame without the permission, a second request
too soon after Escape) leaves the pointer free and raises nothing; listen for
`pointerlockchange` and `pointerlockerror` on `browser.CurrentDocument()` and
read `PointerLockElement()` to learn the outcome. `Map.MouseDelta()` gives the
distance the mouse moved in the frame the most recent `Update` took in, in CSS
pixels, where an axis action bound to mouse motion is limited to [-1, 1]. `Map.WheelDelta()` does the
same for the wheel. `Element.FocusWith(browser.FocusOptions{PreventScroll: true})`
moves keyboard focus to the game without scrolling the frame's page.

## Local check

`opengame dev` serves a local export with a stand-in for the platform; add
`?og-dev-player=signed-in` to see a signed-in player. `opengame check . --json`
checks the export.
