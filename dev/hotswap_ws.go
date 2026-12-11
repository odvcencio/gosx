package dev

import (
	"encoding/json"
	"net/http"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// HotSwapDiagnostic describes a structured compiler or validation diagnostic
// emitted during live .sel / .elio hot-swap without blanking the live scene.
type HotSwapDiagnostic struct {
	Subsystem string `json:"subsystem"`
	Code      string `json:"code,omitempty"`
	File      string `json:"file,omitempty"`
	Line      int    `json:"line,omitempty"`
	Column    int    `json:"column,omitempty"`
	Severity  string `json:"severity"`
	Message   string `json:"message"`
}

type wsClient struct {
	conn *websocket.Conn
	send chan []byte
	// done is closed once by close(); send is never closed, so a sender
	// holding a stale snapshot can never panic on a closed channel.
	done chan struct{}
	once sync.Once
}

func (c *wsClient) close() {
	c.once.Do(func() {
		if c.done != nil {
			close(c.done)
		}
		if c.conn != nil {
			_ = c.conn.Close()
		}
	})
}

// devWSMaxMessageBytes bounds incoming messages, which the dev socket
// discards unread. It is a var so tests can shrink it.
var devWSMaxMessageBytes int64 = 4096

// No CheckOrigin override: Gorilla's default same-origin check applies,
// so a foreign browser origin cannot subscribe to the dev event stream.
var devWSUpgrader = websocket.Upgrader{
	ReadBufferSize:  1024,
	WriteBufferSize: 16 * 1024,
}

var (
	reCodeAtLineCol = regexp.MustCompile(`([A-Z]{2,6}\d{3,5})\s+at\s+(\d+):(\d+):\s*(.+)`)
	reFileLineCol   = regexp.MustCompile(`([^\s:]+\.(?:sel|elio|go|gsx)):(\d+):(\d+):\s*(.+)`)
	reSubsystemFile = regexp.MustCompile(`^(?:selena|elio)\s+([^\s:]+):\s*(.+)`)
)

// ParseHotSwapDiagnostics parses compiler or validator errors into structured
// diagnostics suitable for the dev overlay and WebSocket error frames.
func ParseHotSwapDiagnostics(subsystem string, err error) []HotSwapDiagnostic {
	if err == nil {
		return nil
	}
	raw := strings.TrimSpace(err.Error())
	if raw == "" {
		return nil
	}
	lines := strings.Split(raw, "\n")
	out := make([]HotSwapDiagnostic, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		diag := HotSwapDiagnostic{
			Subsystem: subsystem,
			Severity:  "error",
			Message:   line,
		}
		if m := reSubsystemFile.FindStringSubmatch(line); len(m) == 3 {
			diag.File = m[1]
			diag.Message = strings.TrimSpace(m[2])
		}
		if m := reFileLineCol.FindStringSubmatch(line); len(m) == 5 {
			diag.File = m[1]
			diag.Line, _ = strconv.Atoi(m[2])
			diag.Column, _ = strconv.Atoi(m[3])
			diag.Message = strings.TrimSpace(m[4])
		}
		if m := reCodeAtLineCol.FindStringSubmatch(line); len(m) == 5 {
			diag.Code = m[1]
			diag.Line, _ = strconv.Atoi(m[2])
			diag.Column, _ = strconv.Atoi(m[3])
			diag.Message = strings.TrimSpace(m[4])
		}
		out = append(out, diag)
	}
	return out
}

// ValidateSelenaBatch performs atomic pre-swap validation on every rebuilt
// SelenaUpdate before any live scene swap is dispatched.
func ValidateSelenaBatch(updates []SelenaUpdate) error {
	if len(updates) == 0 {
		return &batchValidationError{subsystem: "selena", msg: "selena: empty update batch"}
	}
	for _, up := range updates {
		if strings.TrimSpace(up.Source) == "" {
			return &batchValidationError{subsystem: "selena", msg: "selena: update missing source path"}
		}
		if len(up.Materials) == 0 {
			return &batchValidationError{subsystem: "selena", msg: "selena " + up.Source + ": update contains no materials"}
		}
		for _, mat := range up.Materials {
			name, _ := mat["material"].(string)
			if strings.TrimSpace(name) == "" {
				return &batchValidationError{subsystem: "selena", msg: "selena " + up.Source + ": material entry missing name"}
			}
			stages := []string{"customVertex", "customFragment", "customVertexWGSL", "customFragmentWGSL"}
			hasStage := false
			for _, key := range stages {
				if src, ok := mat[key].(string); ok && strings.TrimSpace(src) != "" {
					hasStage = true
					if err := checkBalancedBraces(src); err != nil {
						return &batchValidationError{
							subsystem: "selena",
							msg:       "selena " + up.Source + ": " + name + " " + key + ": " + err.Error(),
						}
					}
				}
			}
			if !hasStage {
				return &batchValidationError{
					subsystem: "selena",
					msg:       "selena " + up.Source + ": material " + name + " has no compiled shader stage",
				}
			}
		}
	}
	return nil
}

// ValidateElioBatch performs atomic pre-swap validation on every rebuilt
// ElioUpdate before any live compute graph/kernel swap is dispatched.
func ValidateElioBatch(updates []ElioUpdate) error {
	if len(updates) == 0 {
		return &batchValidationError{subsystem: "elio", msg: "elio: empty update batch"}
	}
	for _, up := range updates {
		if strings.TrimSpace(up.Source) == "" {
			return &batchValidationError{subsystem: "elio", msg: "elio: update missing source path"}
		}
		hasPayload := false
		if len(up.Module) > 0 {
			hasPayload = true
			if kernels, ok := up.Module["kernels"].(map[string]any); ok {
				for kName, raw := range kernels {
					km, _ := raw.(map[string]any)
					if wgsl, _ := km["wgsl"].(string); strings.TrimSpace(wgsl) != "" {
						if err := checkBalancedBraces(wgsl); err != nil {
							return &batchValidationError{
								subsystem: "elio",
								msg:       "elio " + up.Source + ": kernel " + kName + ": " + err.Error(),
							}
						}
					}
				}
			}
		}
		if strings.TrimSpace(up.ComputeWGSL) != "" {
			hasPayload = true
			if err := checkBalancedBraces(up.ComputeWGSL); err != nil {
				return &batchValidationError{
					subsystem: "elio",
					msg:       "elio " + up.Source + ": computeWGSL: " + err.Error(),
				}
			}
		}
		if len(up.Kernels) > 0 {
			hasPayload = true
			for kName, wgsl := range up.Kernels {
				if strings.TrimSpace(wgsl) == "" {
					return &batchValidationError{
						subsystem: "elio",
						msg:       "elio " + up.Source + ": kernel " + kName + " is empty",
					}
				}
				if err := checkBalancedBraces(wgsl); err != nil {
					return &batchValidationError{
						subsystem: "elio",
						msg:       "elio " + up.Source + ": kernel " + kName + ": " + err.Error(),
					}
				}
			}
		}
		if !hasPayload {
			return &batchValidationError{
				subsystem: "elio",
				msg:       "elio " + up.Source + ": update contains no module, computeWGSL, or kernels",
			}
		}
	}
	return nil
}

type batchValidationError struct {
	subsystem string
	msg       string
}

func (e *batchValidationError) Error() string { return e.msg }

func checkBalancedBraces(src string) error {
	depth := 0
	for i := 0; i < len(src); i++ {
		switch src[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth < 0 {
				return &batchValidationError{msg: "unmatched closing '}'"}
			}
		}
	}
	if depth != 0 {
		return &batchValidationError{msg: "unclosed '{'"}
	}
	return nil
}

func (s *Server) handleWebSocket(w http.ResponseWriter, r *http.Request) {
	conn, err := devWSUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}

	conn.SetReadLimit(devWSMaxMessageBytes)
	client := &wsClient{
		conn: conn,
		send: make(chan []byte, 32),
		done: make(chan struct{}),
	}

	s.mu.Lock()
	if s.shuttingDown {
		s.mu.Unlock()
		_ = conn.Close()
		return
	}
	if s.wsClients == nil {
		s.wsClients = make(map[*wsClient]struct{})
	}
	s.wsClients[client] = struct{}{}
	lastBuild := s.lastBuild
	lastErr := s.lastError
	diags := append([]HotSwapDiagnostic(nil), s.lastDiagnostics...)
	compileMs := s.lastCompileMs
	hotSwaps := s.hotSwapCount
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		delete(s.wsClients, client)
		s.mu.Unlock()
		client.close()
	}()

	// Initial hello frame over WebSocket.
	if hello, err := json.Marshal(map[string]any{
		"event": "connected",
		"time":  time.Now().Format(time.RFC3339Nano),
		"data": map[string]any{
			"lastBuild":   lastBuild.Format(time.RFC3339Nano),
			"error":       lastErr,
			"diagnostics": diags,
			"compileMs":   compileMs,
			"hotSwaps":    hotSwaps,
		},
	}); err == nil {
		select {
		case client.send <- hello:
		case <-client.done:
		default:
		}
	}

	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		for {
			if _, _, readErr := conn.ReadMessage(); readErr != nil {
				return
			}
		}
	}()

	heartbeat := time.NewTicker(25 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-client.done:
			return
		case msg := <-client.send:
			_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if err := conn.WriteMessage(websocket.TextMessage, msg); err != nil {
				return
			}
		case <-heartbeat.C:
			_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if err := conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		case <-readDone:
			return
		}
	}
}

func (s *Server) broadcastWS(name string, seq uint64, payload any) {
	s.mu.RLock()
	n := len(s.wsClients)
	if n == 0 {
		s.mu.RUnlock()
		return
	}
	clients := make([]*wsClient, 0, n)
	for c := range s.wsClients {
		clients = append(clients, c)
	}
	s.mu.RUnlock()

	frame, err := json.Marshal(map[string]any{
		"event": name,
		"seq":   seq,
		"time":  time.Now().Format(time.RFC3339Nano),
		"data":  payload,
	})
	if err != nil {
		return
	}
	for _, c := range clients {
		select {
		case c.send <- frame:
		case <-c.done:
		default:
		}
	}
}

func diffSelenaMaterials(prev *SelenaUpdate, next SelenaUpdate) (changed []map[string]any, unchanged []string, isDelta bool) {
	if prev == nil || len(prev.Materials) == 0 {
		return next.Materials, nil, false
	}
	prevByName := make(map[string]map[string]any, len(prev.Materials))
	for _, m := range prev.Materials {
		if name, _ := m["material"].(string); name != "" {
			prevByName[name] = m
		}
	}
	for _, m := range next.Materials {
		name, _ := m["material"].(string)
		if old, ok := prevByName[name]; ok && reflect.DeepEqual(old, m) {
			unchanged = append(unchanged, name)
			continue
		}
		changed = append(changed, m)
	}
	if len(changed) == 0 {
		return next.Materials, nil, false
	}
	return changed, unchanged, len(unchanged) > 0
}

func diffElioUpdate(prev *ElioUpdate, next ElioUpdate) (ElioUpdate, bool) {
	if prev == nil {
		return next, false
	}
	delta := next
	trimmed := false
	if len(prev.Kernels) > 0 && len(next.Kernels) > 0 {
		changedKernels := make(map[string]string, len(next.Kernels))
		for k, v := range next.Kernels {
			if prev.Kernels[k] != v {
				changedKernels[k] = v
			} else {
				trimmed = true
			}
		}
		if len(changedKernels) > 0 {
			delta.Kernels = changedKernels
		}
	}
	return delta, trimmed
}
