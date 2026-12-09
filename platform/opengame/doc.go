// Package opengame is the GoSX adapter for the OpenGame platform
// (opengame.io). A Go WebAssembly game calls it for the five things a game on
// OpenGame has to do: say when it is playable (Ready), stop when the page
// pauses it (OnPause), go silent when the page mutes it (OnHostMute), learn
// who is playing (OnPlayerChange) and ask for fullscreen (RequestFullscreen).
// It also sends analytics events (Track), submits scores to the game's
// leaderboards (SubmitScore) and unlocks its achievements (UnlockAchievement).
//
// The game writes no JavaScript. The page opts in with
//
//	rt.RequireFeature(opengame.Feature)
//
// and the GoSX runtime then loads a small browser chunk
// (client/runtime/host/opengame.ts) that talks to OpenGame.bridge. Inside an
// OpenGame frame that chunk fetches the vendored SDK
// (client/js/vendor/opengame-sdk.ts, @opengamehq/sdk 0.5.1, Apache-2.0) from
// the game's own files, never from a CDN. A page that does not opt in loads
// nothing.
//
// Three rules hold on every platform:
//
//   - Nothing waits on the platform. Init, Ready, RequestFullscreen, Track,
//     SubmitScore and UnlockAchievement return at once. Answers arrive later
//     through the callbacks, and a refusal is an answer like any other.
//   - Outside OpenGame (a native build, a browser tab outside a frame, a page
//     that did not opt in) every call is a no-op and the game is never held
//     paused or muted.
//   - Ready reaches the platform once, however often it is called.
//
// Pause and mute follow the SDK's contract. A pause means stop the simulation,
// its clocks and timers and the audio, and on resume do not replay the time
// that passed. Inside a frame the game is held muted until the SDK's init
// settles, because the SDK reports "not muted" until the page first says
// otherwise; after that HostMuted follows the page's mute button.
//
// A game calls the package-level functions. Tests build an Adapter over a fake
// Host with New.
package opengame
