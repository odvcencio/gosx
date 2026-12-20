package budgets_test

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type measuredBudgetDocument struct {
	Schema       string                     `json:"schema"`
	Profile      budgetProvenanceReference  `json:"profile"`
	Coefficients budgetProvenanceReference  `json:"coefficients"`
	Toolchain    budgetProvenanceReference  `json:"toolchain"`
	Fixtures     budgetProvenanceReference  `json:"fixtures"`
	PageTypes    map[string]json.RawMessage `json:"pageTypes"`
}

type budgetProvenanceReference struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
}

type budgetPageType struct {
	Allocation *budgetAllocation `json:"allocation"`
}

type budgetAllocation struct {
	Status      string                     `json:"status"`
	InputSHA256 string                     `json:"inputSHA256"`
	Provenance  map[string]json.RawMessage `json:"provenance"`
}

func TestBudgetAllocationProvenance(t *testing.T) {
	const budgetPath = "gosx.budget.json"
	data, err := os.ReadFile(budgetPath)
	if err != nil {
		t.Fatal(err)
	}

	var doc measuredBudgetDocument
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatalf("decode %s: %v", budgetPath, err)
	}
	if strings.TrimSpace(doc.Schema) == "" {
		t.Fatal("budget schema must be non-empty")
	}

	for name, ref := range map[string]budgetProvenanceReference{
		"profile":      doc.Profile,
		"coefficients": doc.Coefficients,
		"toolchain":    doc.Toolchain,
		"fixtures":     doc.Fixtures,
	} {
		if strings.TrimSpace(ref.File) == "" {
			t.Errorf("%s provenance file must be non-empty", name)
			continue
		}
		if strings.TrimSpace(ref.SHA256) == "" {
			t.Errorf("%s provenance sha256 must be non-empty", name)
			continue
		}
		input, err := os.ReadFile(filepath.Join("..", "..", ref.File))
		if err != nil {
			t.Errorf("read %s provenance file %q: %v", name, ref.File, err)
			continue
		}
		digest := sha256.Sum256(input)
		actual := hex.EncodeToString(digest[:])
		if !strings.EqualFold(actual, ref.SHA256) {
			t.Errorf("%s provenance sha256 mismatch for %s: got %s, want %s", name, ref.File, actual, ref.SHA256)
		}
	}

	if len(doc.PageTypes) == 0 {
		t.Fatal("budget pageTypes must be non-empty")
	}
	measured, illustrative := 0, 0
	for name, rawPageType := range doc.PageTypes {
		var pageType budgetPageType
		if err := json.Unmarshal(rawPageType, &pageType); err != nil {
			t.Errorf("decode pageTypes.%s: %v", name, err)
			continue
		}
		if pageType.Allocation == nil {
			t.Errorf("pageTypes.%s.allocation is required", name)
			continue
		}
		allocation := pageType.Allocation
		if strings.TrimSpace(allocation.InputSHA256) == "" {
			t.Errorf("pageTypes.%s.allocation.inputSHA256 must be non-empty", name)
		}
		switch allocation.Status {
		case "measured":
			measured++
			if len(allocation.Provenance) == 0 {
				t.Errorf("pageTypes.%s.allocation.provenance must be non-empty for measured data", name)
			}
		case "illustrative":
			illustrative++
		default:
			t.Errorf("pageTypes.%s.allocation.status must be measured or illustrative, got %q", name, allocation.Status)
		}
	}

	t.Logf("gosx budget allocations: measured=%d illustrative=%d", measured, illustrative)
	if measured+illustrative != len(doc.PageTypes) {
		t.Errorf("allocation status counts (%d measured, %d illustrative) do not cover %d page types", measured, illustrative, len(doc.PageTypes))
	}
}
