package opengame

import (
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"time"
	"unicode/utf8"
)

// Requester is the part of a Host that carries a request with an answer. A
// Host without it offers no leaderboards and no achievements: SubmitScore and
// UnlockAchievement then return ErrUnavailable.
type Requester interface {
	// Request sends the SDK bridge operation op with a JSON object of
	// arguments, and returns at once. id is the caller's name for the request.
	// The host reports the answer through the sink given to Open, as kind
	// "result" with the payload {"id": id, "result": r}, where r is the SDK's
	// result: {"ok": true, "value": ...} or {"ok": false, "error": "...",
	// "reason": "..."}. It returns false when nothing was sent, and then
	// reports no answer.
	Request(id int, op, argsJSON string) bool
}

// Result is the platform's answer to SubmitScore or UnlockAchievement. Every
// number a game reports is the game's own claim, and a refusal is an ordinary
// answer: the game keeps playing on every one of them.
type Result struct {
	// OK is true when the platform took the request.
	OK bool
	// Error is the SDK's code when OK is false: "unavailable" outside a
	// signed-in session, "unavailable_in_preview" for an achievement in the
	// owner's private preview, "board_unavailable" for a board that
	// opengame.json does not declare, "rate_limited", "network", and the
	// others in the SDK's error table. It is "timeout" when the platform gave
	// no answer in time.
	Error string
	// Reason is the SDK's hint for the error, when it gave one.
	Reason string
	// Value is the SDK's value as JSON, when it gave one. For a score it holds
	// score, state ("ok", "clamped" or "rejected"), best and preview.
	Value json.RawMessage
}

// ErrInvalidRequest reports a board, score, metadata or achievement that the
// SDK would refuse. Nothing was sent.
var ErrInvalidRequest = errors.New("opengame: invalid request")

// SDK limits for boards, scores and achievements (README, "Leaderboards" and
// "Achievements").
const (
	MaxKeyLen          = 48
	MaxMetaTextLen     = 24
	MaxMetaBytes       = 384
	requestTimeout     = 30 * time.Second
	maxPendingRequests = 64
)

var (
	boardKey      = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)
	achievementID = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)
	// metaText and metaNumber are the SDK's score metadata allowlist.
	metaText   = map[string]bool{"label": true, "mode": true, "level": true, "character": true}
	metaNumber = map[string]bool{"duration_ms": true, "accuracy": true, "combo": true}
)

type pendingRequest struct {
	done func(Result)
	at   time.Time
}

// SubmitScore sends a score to a leaderboard that opengame.json declares, and
// returns at once. The board key is lowercase letters, digits and underscores,
// starting with a letter, 48 characters at most; the score is a finite number.
// meta may use label, mode, level and character with strings of 24 characters
// at most (level is a string here, though Track takes it as a number too), and
// duration_ms, accuracy and combo with finite numbers, 384 bytes in all. Use
// it for game context such as a mode or a difficulty, never for personal
// details.
//
// done may be nil. Otherwise it is called once with the platform's answer,
// later and on the goroutine the host reports on. A game shows a refusal or
// ignores it; it never waits for the answer before letting the player go on.
//
// The error is ErrInvalidRequest when the SDK would refuse the arguments,
// ErrUnavailable outside OpenGame, and ErrRateLimited while 64 earlier
// requests are still unanswered. done is not called when an error is returned.
func (a *Adapter) SubmitScore(board string, score float64, meta map[string]any, done func(Result)) error {
	args, err := checkScore(board, score, meta)
	if err != nil {
		return err
	}
	return a.request("board.submit", args, done)
}

// UnlockAchievement unlocks an achievement that opengame.json declares, and
// returns at once. The id is lowercase letters, digits, hyphens and
// underscores, starting with a letter or digit, 48 characters at most.
// Unlocking one twice is harmless. In the owner's private preview the platform
// answers "unavailable_in_preview" every time; achievements unlock once the
// game is published.
//
// done and the returned error work as they do for SubmitScore.
func (a *Adapter) UnlockAchievement(id string, done func(Result)) error {
	if len(id) == 0 || len(id) > MaxKeyLen || !achievementID.MatchString(id) {
		return ErrInvalidRequest
	}
	raw, err := json.Marshal(map[string]string{"id": id})
	if err != nil {
		return ErrInvalidRequest
	}
	return a.request("achievements.unlock", string(raw), done)
}

func checkScore(board string, score float64, meta map[string]any) (string, error) {
	if len(board) == 0 || len(board) > MaxKeyLen || !boardKey.MatchString(board) {
		return "", ErrInvalidRequest
	}
	if math.IsNaN(score) || math.IsInf(score, 0) {
		return "", ErrInvalidRequest
	}
	args := map[string]any{"key": board, "score": score}
	if len(meta) > 0 {
		clean := make(map[string]any, len(meta))
		for k, v := range meta {
			switch {
			case metaText[k]:
				s, ok := v.(string)
				if !ok || utf8.RuneCountInString(s) > MaxMetaTextLen {
					return "", ErrInvalidRequest
				}
				clean[k] = s
			case metaNumber[k]:
				n, ok := finiteNumber(v)
				if !ok {
					return "", ErrInvalidRequest
				}
				clean[k] = n
			default:
				return "", ErrInvalidRequest
			}
		}
		raw, err := json.Marshal(clean)
		if err != nil || len(raw) > MaxMetaBytes {
			return "", ErrInvalidRequest
		}
		args["meta"] = clean
	}
	raw, err := json.Marshal(args)
	if err != nil {
		return "", ErrInvalidRequest
	}
	return string(raw), nil
}

// finiteNumber accepts the number types a game holds and refuses NaN and the
// infinities, which JSON cannot carry.
func finiteNumber(v any) (any, bool) {
	switch x := v.(type) {
	case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64:
		return x, true
	case float32:
		f := float64(x)
		return f, !math.IsNaN(f) && !math.IsInf(f, 0)
	case float64:
		return x, !math.IsNaN(x) && !math.IsInf(x, 0)
	}
	return nil, false
}

// request registers done under a fresh id and hands the request to the host.
func (a *Adapter) request(op, args string, done func(Result)) error {
	a.mu.Lock()
	asker, ok := a.host.(Requester)
	if a.host == nil || !a.active || !ok {
		a.mu.Unlock()
		return ErrUnavailable
	}
	var late []func(Result)
	if len(a.pending) >= maxPendingRequests {
		// Requests the platform never answered give way once it has had its time.
		now := a.now()
		for id, p := range a.pending {
			if now.Sub(p.at) >= requestTimeout {
				if p.done != nil {
					late = append(late, p.done)
				}
				delete(a.pending, id)
			}
		}
	}
	if len(a.pending) >= maxPendingRequests {
		a.mu.Unlock()
		return ErrRateLimited
	}
	if a.pending == nil {
		a.pending = map[int]pendingRequest{}
	}
	a.nextRequest++
	id := a.nextRequest
	a.pending[id] = pendingRequest{done: done, at: a.now()}
	a.mu.Unlock()
	for _, f := range late {
		f(Result{Error: "timeout"})
	}
	if !asker.Request(id, op, args) {
		a.mu.Lock()
		delete(a.pending, id)
		a.mu.Unlock()
		return ErrUnavailable
	}
	return nil
}

// answer takes one "result" report from the host.
func (a *Adapter) answer(payload string) {
	var raw struct {
		ID     *int `json:"id"`
		Result *struct {
			OK     bool            `json:"ok"`
			Error  string          `json:"error"`
			Reason string          `json:"reason"`
			Value  json.RawMessage `json:"value"`
		} `json:"result"`
	}
	if json.Unmarshal([]byte(payload), &raw) != nil || raw.ID == nil || raw.Result == nil {
		return
	}
	a.mu.Lock()
	p, ok := a.pending[*raw.ID]
	delete(a.pending, *raw.ID)
	a.mu.Unlock()
	if !ok || p.done == nil {
		return
	}
	r := Result{OK: raw.Result.OK, Error: raw.Result.Error, Reason: raw.Result.Reason}
	if len(raw.Result.Value) > 0 && string(raw.Result.Value) != "null" {
		r.Value = append(json.RawMessage(nil), raw.Result.Value...)
	}
	p.done(r)
}
