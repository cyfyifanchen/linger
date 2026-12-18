package agentsendmessage

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
)

func TestValidateComputerScreenshotInput(t *testing.T) {
	sum := sha256.Sum256([]byte("jpeg-bytes"))
	digest := hex.EncodeToString(sum[:])
	validInvocation := "agent-invocation-sha256:" + digest

	valid := ComputerScreenshotInput{
		InvocationID: validInvocation,
		MediaType:    "image/jpeg",
		SizeBytes:    128,
		SHA256:       digest,
		Summary:      "  Checking   PR #42   release checks (1/3)  ",
	}
	if err := ValidateComputerScreenshotInput(valid); err != nil {
		t.Fatalf("expected valid input, got %v", err)
	}
	normalized, err := normalizeComputerScreenshotInput(valid)
	if err != nil {
		t.Fatalf("normalize valid input: %v", err)
	}
	if normalized.filename != "computer-progress.jpg" {
		t.Fatalf("default filename = %q, want computer-progress.jpg", normalized.filename)
	}
	if normalized.summary != "Checking PR #42 release checks (1/3)" {
		t.Fatalf("summary = %q", normalized.summary)
	}

	unicodeValid := ComputerScreenshotInput{
		InvocationID: validInvocation,
		MediaType:    "image/png",
		Filename:     "Spoofed Name.png",
		SizeBytes:    128,
		SHA256:       digest,
		Summary:      "\u6b63\u5728\u6253\u5f00\u8fd0\u7ef4\u770b\u677f\uff0c\u6838\u5bf9\u670d\u52a1\u72b6\u6001",
	}
	unicodeNorm, err := normalizeComputerScreenshotInput(unicodeValid)
	if err != nil {
		t.Fatalf("normalize unicode valid input: %v", err)
	}
	if unicodeNorm.filename != "computer-progress.png" {
		t.Fatalf("stored filename must be server-derived, got %q", unicodeNorm.filename)
	}
	if unicodeNorm.summary != unicodeValid.Summary {
		t.Fatalf("unicode summary = %q", unicodeNorm.summary)
	}

	// Backward-compatible image-only input without summary produces empty summary.
	plainNorm, err := normalizeComputerScreenshotInput(ComputerScreenshotInput{
		InvocationID: validInvocation,
		MediaType:    "image/jpeg",
		SizeBytes:    64,
		SHA256:       digest,
	})
	if err != nil || plainNorm.summary != "" {
		t.Fatalf("plain input err=%v summary=%q want empty", err, plainNorm.summary)
	}

	cases := []struct {
		name  string
		input ComputerScreenshotInput
	}{
		{name: "bad invocation id", input: ComputerScreenshotInput{InvocationID: "bad", MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest}},
		{name: "unsupported media type", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "text/html", SizeBytes: 10, SHA256: digest}},
		{name: "zero size", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 0, SHA256: digest}},
		{name: "oversize", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: MaxComputerScreenshotBytes + 1, SHA256: digest}},
		{name: "bad sha256", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: "not-hex"}},
		{name: "path traversal filename", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/png", Filename: "../a.png", SizeBytes: 10, SHA256: digest}},
		{name: "summary multiline", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "line1\nline2"}},
		{name: "summary too long", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: strings.Repeat("a", maxComputerScreenshotSummaryRunes+1)}},
		{name: "summary url scheme", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Opening https://evil.com now"}},
		{name: "summary www autolink", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Verify www.evil.com"}},
		{name: "summary mention", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Ping @Alice now"}},
		{name: "summary markdown link", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Click [here](evil)"}},
		{name: "summary markdown heading", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "# Fake heading"}},
		{name: "summary markdown heading no space", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "##FakeHeading"}},
		{name: "summary markdown emphasis", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Reviewing **important** page"}},
		{name: "summary backtick", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Running `cmd`"}},
		{name: "summary html tag", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Opening <b>page</b>"}},
		{name: "summary html entity url", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Open https&colon;//evil.com"}},
		{name: "summary numeric entity url", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Visit www&#46;evil.com"}},
		{name: "summary hex entity mail", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "Ping alice&#x40;evil.com"}},
		{name: "summary horizontal rule", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "---"}},
		{name: "summary bullet list", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "- Confirm transfer"}},
		{name: "summary ordered list", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "1. Confirm transfer"}},
		{name: "summary javascript scheme", input: ComputerScreenshotInput{InvocationID: validInvocation, MediaType: "image/jpeg", SizeBytes: 10, SHA256: digest, Summary: "javascript:alert(1)"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := ValidateComputerScreenshotInput(tc.input); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}
