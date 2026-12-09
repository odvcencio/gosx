package opengame

var std = New(platformHost())

// Init starts the session. It returns at once. Call it at engine start,
// before the heavy loads. Outside OpenGame it does nothing.
func Init() { std.Init() }

// Active reports whether this page can talk to OpenGame.
func Active() bool { return std.Active() }

// CurrentEnv returns what the platform has said about this page so far.
func CurrentEnv() Env { return std.Env() }

// Ready tells the platform the game is playable, once. Call it on the first
// frame the player can act in.
func Ready() { std.Ready() }

// Paused reports whether the page has paused the game.
func Paused() bool { return std.Paused() }

// HostMuted reports whether the game must be silent.
func HostMuted() bool { return std.HostMuted() }

// CurrentPlayer returns the player and whether the platform has sent one.
func CurrentPlayer() (Player, bool) { return std.Player() }

// OnPause calls f when the page pauses or resumes the game.
func OnPause(f func(paused bool)) (cancel func()) { return std.OnPause(f) }

// OnHostMute calls f when the page's mute state changes. Inside a frame the
// game is held muted until the SDK's init settles.
func OnHostMute(f func(muted bool)) (cancel func()) { return std.OnHostMute(f) }

// OnPlayerChange calls f when the player arrives or changes.
func OnPlayerChange(f func(Player)) (cancel func()) { return std.OnPlayerChange(f) }

// OnFullscreen calls f when the page enters or leaves fullscreen.
func OnFullscreen(f func(active bool)) (cancel func()) { return std.OnFullscreen(f) }

// RequestFullscreen asks the OpenGame page for fullscreen, from the player's
// click or key press. It returns false outside OpenGame.
func RequestFullscreen() bool { return std.RequestFullscreen() }

// Track sends an analytics event; see Adapter.Track for the limits.
func Track(event string, props map[string]any) error { return std.Track(event, props) }

// SubmitScore sends a score to a leaderboard that opengame.json declares; see
// Adapter.SubmitScore for the limits and the answer.
func SubmitScore(board string, score float64, meta map[string]any, done func(Result)) error {
	return std.SubmitScore(board, score, meta, done)
}

// UnlockAchievement unlocks an achievement that opengame.json declares; see
// Adapter.UnlockAchievement.
func UnlockAchievement(id string, done func(Result)) error {
	return std.UnlockAchievement(id, done)
}
