package lsp

import (
	"bufio"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestServerProtocolLifecycleUnknownMethodAndOversizedHeader(t *testing.T) {
	var in bytes.Buffer
	writeFramedJSON(&in, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`)
	writeFramedJSON(&in, `{"jsonrpc":"2.0","id":2,"method":"workspace/unknownFeature","params":{}}`)
	writeFramedJSON(&in, `{"jsonrpc":"2.0","id":3,"method":"shutdown","params":{}}`)
	writeFramedJSON(&in, `{"jsonrpc":"2.0","id":4,"method":"textDocument/hover","params":{}}`)
	writeFramedJSON(&in, `{"jsonrpc":"2.0","method":"exit"}`)

	var out bytes.Buffer
	if err := Serve(&in, &out); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}

	r := bufio.NewReader(&out)
	var gotUnknown, gotPostShutdown *responseError
	for i := 0; i < 4; i++ {
		payload, err := readMessage(r)
		if err != nil {
			t.Fatalf("readMessage %d: %v", i, err)
		}
		var resp response
		if err := json.Unmarshal(payload, &resp); err != nil {
			t.Fatalf("unmarshal response %d: %v", i, err)
		}
		switch string(resp.ID) {
		case "2":
			gotUnknown = resp.Error
		case "4":
			gotPostShutdown = resp.Error
		}
	}
	if gotUnknown == nil || gotUnknown.Code != -32601 {
		t.Fatalf("unknown method error = %+v, want -32601", gotUnknown)
	}
	if gotPostShutdown == nil || gotPostShutdown.Code != -32600 {
		t.Fatalf("post-shutdown error = %+v, want -32600", gotPostShutdown)
	}

	oversized := bytes.NewBufferString("Content-Length: 67108864\r\n\r\n")
	if err := Serve(oversized, &bytes.Buffer{}); err == nil || !strings.Contains(err.Error(), "exceeds max") {
		t.Fatalf("expected max size error, got %v", err)
	}
}

func TestShutdownResponseHasNullResult(t *testing.T) {
	var in bytes.Buffer
	writeFramedJSON(&in, `{"jsonrpc":"2.0","id":3,"method":"shutdown","params":{}}`)
	writeFramedJSON(&in, `{"jsonrpc":"2.0","method":"exit"}`)

	var out bytes.Buffer
	if err := Serve(&in, &out); err != nil {
		t.Fatalf("Serve failed: %v", err)
	}
	payload, err := readMessage(bufio.NewReader(&out))
	if err != nil {
		t.Fatalf("readMessage: %v", err)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(payload, &obj); err != nil {
		t.Fatalf("unmarshal response: %v (%s)", err, payload)
	}
	result, ok := obj["result"]
	if !ok {
		t.Fatalf("shutdown response missing result key: %s", payload)
	}
	if string(result) != "null" {
		t.Fatalf("shutdown result = %s, want null", result)
	}
	if _, ok := obj["error"]; ok {
		t.Fatalf("shutdown response must not have error: %s", payload)
	}
}

func TestDiagnosticsAndSymbolsUseUTF16ColumnsAfterNonASCII(t *testing.T) {
	for _, tc := range []struct {
		name      string
		prefix    string
		wantDelta int
	}{
		{name: "e-acute", prefix: "/* ééé ", wantDelta: 3},
		{name: "emoji", prefix: "/* 🚀🚀🚀 ", wantDelta: 6},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source := "package app\n\n" + tc.prefix + "*/ func broken() Node {\n\treturn <div>ok</div>\n}\n"
			diags := Analyze("page.gsx", []byte(source))
			if len(diags) == 0 {
				t.Fatalf("expected diagnostics")
			}
			wantDiag := positionForOffset(source, strings.Index(source, "func broken"))
			found := false
			for _, d := range diags {
				if strings.Contains(d.Message, "uppercase") {
					found = true
					if d.Range.Start != wantDiag {
						t.Fatalf("diagnostic start = %+v, want UTF-16 %+v (byte column would be %+v)", d.Range.Start, wantDiag, Position{Line: wantDiag.Line, Character: wantDiag.Character + tc.wantDelta})
					}
				}
			}
			if !found {
				t.Fatalf("no uppercase diagnostic in %+v", diags)
			}

			symSource := "package app\n\n" + tc.prefix + "*/ func Card() Node {\n\treturn <div>ok</div>\n}\n\nfunc Page() Node {\n\treturn <main><Card /></main>\n}\n"
			symbols := DocumentSymbols("page.gsx", []byte(symSource))
			if len(symbols) != 2 {
				t.Fatalf("symbols = %#v", symbols)
			}
			wantSel := positionForOffset(symSource, strings.Index(symSource, "Card()"))
			if symbols[0].SelectionRange.Start != wantSel {
				t.Fatalf("selection start = %+v, want UTF-16 %+v", symbols[0].SelectionRange.Start, wantSel)
			}
		})
	}
}

func TestUTF16PositionConversions(t *testing.T) {
	src := "ab\U0001F680cd\nef\n"
	// 🚀 occupies 4 UTF-8 bytes and 2 UTF-16 code units starting at UTF-16 char 2.
	if got := positionOffset(src, Position{Line: 0, Character: 4}); got != len("ab\U0001F680") {
		t.Fatalf("positionOffset(0,4) = %d, want %d", got, len("ab\U0001F680"))
	}
	if got := positionForOffset(src, len("ab\U0001F680c")); got != (Position{Line: 0, Character: 5}) {
		t.Fatalf("positionForOffset = %+v, want Line:0 Character:5", got)
	}
}

func TestAnalyzeProjectFiltersSiblingFileDiagnostics(t *testing.T) {
	dir := t.TempDir()
	goMod := "module example.com/app\n\ngo 1.24\n"
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte(goMod), 0644); err != nil {
		t.Fatal(err)
	}
	aPath := filepath.Join(dir, "a.gsx")
	bPath := filepath.Join(dir, "b.gsx")
	aSrc := "package main\n\nfunc Clean() Node {\n\treturn <div>ok</div>\n}\n"
	bSrc := "package main\n\nfunc NeedsForm() Node {\n\treturn <form method=\"post\" action={actionPath(\"missing\")}></form>\n}\n"
	if err := os.WriteFile(aPath, []byte(aSrc), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bPath, []byte(bSrc), 0644); err != nil {
		t.Fatal(err)
	}
	if diags := AnalyzeProject(aPath); len(diags) != 0 {
		t.Fatalf("AnalyzeProject(%s) returned sibling diagnostics: %+v", aPath, diags)
	}
}
