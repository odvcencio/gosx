package desktop

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestApplyStagedUpdateCommitsVerifiedCandidate(t *testing.T) {
	dir := t.TempDir()
	candidate := filepath.Join(dir, "download")
	target := filepath.Join(dir, "app")
	if err := os.WriteFile(candidate, []byte("new executable"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("old executable"), 0700); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256([]byte("new executable"))
	checked := false
	result, err := ApplyStagedUpdate(context.Background(), StagedUpdateOptions{
		CandidatePath: candidate, TargetPath: target, ExpectedSHA256: hex.EncodeToString(digest[:]),
		HealthCheck: func(_ context.Context, path string) error {
			checked = true
			got, err := os.ReadFile(path)
			if err != nil || string(got) != "new executable" {
				t.Fatalf("health check saw %q, err %v", got, err)
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(target)
	if err != nil || string(got) != "new executable" {
		t.Fatalf("target = %q, err %v", got, err)
	}
	if !checked || !result.Committed || result.RolledBack || result.SHA256 != hex.EncodeToString(digest[:]) {
		t.Fatalf("unexpected result %+v, checked=%v", result, checked)
	}
	if info, err := os.Stat(target); err != nil || info.Mode().Perm() != 0700 {
		t.Fatalf("target mode = %v, err %v", info, err)
	}
}

func TestApplyStagedUpdateMismatchLeavesTargetUntouched(t *testing.T) {
	dir := t.TempDir()
	candidate, target := filepath.Join(dir, "download"), filepath.Join(dir, "app")
	_ = os.WriteFile(candidate, []byte("candidate"), 0600)
	_ = os.WriteFile(target, []byte("existing"), 0600)
	_, err := ApplyStagedUpdate(context.Background(), StagedUpdateOptions{
		CandidatePath: candidate, TargetPath: target, ExpectedSHA256: hex.EncodeToString(make([]byte, sha256.Size)),
	})
	if err == nil {
		t.Fatal("expected digest mismatch")
	}
	got, readErr := os.ReadFile(target)
	if readErr != nil || string(got) != "existing" {
		t.Fatalf("existing target changed: %q, err %v", got, readErr)
	}
}

func TestApplyStagedUpdateHealthFailureRollsBack(t *testing.T) {
	dir := t.TempDir()
	candidate, target := filepath.Join(dir, "download"), filepath.Join(dir, "app")
	_ = os.WriteFile(candidate, []byte("candidate"), 0600)
	_ = os.WriteFile(target, []byte("existing"), 0600)
	digest := sha256.Sum256([]byte("candidate"))
	result, err := ApplyStagedUpdate(context.Background(), StagedUpdateOptions{
		CandidatePath: candidate, TargetPath: target, ExpectedSHA256: hex.EncodeToString(digest[:]),
		HealthCheck: func(context.Context, string) error { return errors.New("failed startup") },
	})
	if err == nil || !result.RolledBack || result.Committed {
		t.Fatalf("expected automatic rollback, result=%+v err=%v", result, err)
	}
	got, readErr := os.ReadFile(target)
	if readErr != nil || string(got) != "existing" {
		t.Fatalf("rollback target = %q, err %v", got, readErr)
	}
}

func TestApplyStagedUpdateCancellationAndValidation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := ApplyStagedUpdate(ctx, StagedUpdateOptions{})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled update error = %v", err)
	}
	_, err = ApplyStagedUpdate(context.Background(), StagedUpdateOptions{CandidatePath: "a", TargetPath: "b", ExpectedSHA256: "bad"})
	if !errors.Is(err, ErrInvalidOptions) {
		t.Fatalf("invalid digest error = %v", err)
	}
}
