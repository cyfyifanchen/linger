package native

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
)

const (
	maxPiResumeBytes   = 64 << 20
	maxPiResumeEntries = 64 << 10
)

// EstimatePiResumeTokens counts prompt text and Pi's projected active branch.
// An unverified transcript must go through Pi's normal resume.
func EstimatePiResumeTokens(ctx context.Context, prompt string, spec RunSpec, vision bool) (int, bool) {
	if !piValidSessionID(spec.ResumeID) || spec.Dir == "" || spec.RuntimeHome == "" {
		return 0, false
	}
	for _, path := range []string{filepath.Dir(spec.RuntimeHome), spec.RuntimeHome} {
		if info, err := os.Lstat(path); err != nil || !info.IsDir() {
			return 0, false
		}
	}
	root, err := os.OpenRoot(spec.RuntimeHome)
	if err != nil {
		return 0, false
	}
	defer root.Close()
	file, info, err := runtimehistory.OpenPiTranscript(ctx, root, spec.ResumeID)
	if err != nil {
		return 0, false
	}
	defer file.Close()
	if info.Size() <= 0 || info.Size() > maxPiResumeBytes {
		return 0, false
	}
	dir, err := filepath.EvalSymlinks(spec.Dir)
	if err != nil {
		return 0, false
	}
	reader := bufio.NewReader(io.NewSectionReader(file, 0, info.Size()))
	line, err := reader.ReadBytes('\n')
	if !json.Valid(line) || !piSessionHeaderValid(bytes.NewReader(line), spec.ResumeID, dir) {
		return 0, false
	}
	entries := make(map[string]*piSessionEntry)
	leaf := ""
	for err == nil {
		line, err = reader.ReadBytes('\n')
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		var entry piSessionEntry
		if ctx.Err() != nil || len(entries) >= maxPiResumeEntries || json.Unmarshal(line, &entry) != nil ||
			entry.ID == "" || entry.Type == "" || entry.Type == "session" || entries[entry.ID] != nil {
			return 0, false
		}
		entries[entry.ID] = &entry
		leaf = entry.ID
	}
	if err != io.EOF || ctx.Err() != nil {
		return 0, false
	}
	// Branches can share ancestors, but revisiting an ID in the same walk
	// means a cycle. Validate even the history hidden by compaction.
	visited := make(map[string]string, len(entries))
	for start := range entries {
		for id := start; id != ""; id = entries[id].ParentID {
			if entries[id] == nil || visited[id] == start || ctx.Err() != nil {
				return 0, false
			}
			if visited[id] != "" {
				break
			}
			visited[id] = start
		}
	}
	path := make([]piSessionEntry, 0, len(entries))
	for leaf != "" {
		entry := entries[leaf]
		path = append(path, *entry)
		leaf = entry.ParentID
	}
	slices.Reverse(path)

	effectiveSystem := piEffectiveSystemPrompt(spec)
	tokens := piTextTokens(effectiveSystem) + piTextTokens(prompt)
	for _, entry := range piBuildSessionProjection(path) {
		if ctx.Err() != nil {
			return 0, false
		}
		for _, msg := range entry.messages {
			if msg.Role == "system" && effectiveSystem != "" {
				continue
			}
			tokens += piResumeMessageTokens(msg, vision)
		}
	}
	return tokens, true
}

// Round once across all fragments of a text, even when fitting hints one rune at a time.
type piTextSize struct {
	bytes, ascii, nonASCII int
}

func (s *piTextSize) addRune(r rune) {
	if r < utf8.RuneSelf {
		s.ascii++
		s.bytes++
	} else {
		s.nonASCII++
		s.bytes += utf8.RuneLen(r)
	}
}

func (s *piTextSize) add(text string) {
	for _, r := range text {
		s.addRune(r)
	}
}

func (s piTextSize) tokens() int {
	return (s.ascii+3)/4 + (s.nonASCII*2+2)/3
}

func piTextTokens(text string) int {
	var size piTextSize
	size.add(text)
	return size.tokens()
}

// Match the managed Pi extension's one text marker per contiguous group of
// omitted images.
func piProjectedBlocks(msg piContextMsg, vision bool) []piContentBlock {
	var blocks []piContentBlock
	if json.Unmarshal(msg.Content, &blocks) != nil {
		return nil
	}
	if vision {
		return blocks
	}
	marker := "(image omitted: model does not support images)"
	if msg.Role == "toolResult" {
		marker = "(tool image omitted: model does not support images)"
	}
	kept := blocks[:0]
	for _, block := range blocks {
		if block.Type == "image" || block.Type == "image_url" || block.Type == "input_image" || block.HasImageURL ||
			(block.Type == "resource" && strings.HasPrefix(block.ResourceMIME, "image/")) {
			if len(kept) == 0 || kept[len(kept)-1].Text != marker {
				kept = append(kept, piContentBlock{Type: "text", Text: marker})
			}
			continue
		}
		kept = append(kept, block)
	}
	return kept
}

func piResumeMessageTokens(msg piContextMsg, vision bool) int {
	tokens := piTextTokens(msg.Summary) + piTextTokens(msg.Command) + piTextTokens(msg.Output)
	for _, section := range msg.Sections {
		tokens += piTextTokens(section)
	}
	if piIsJSONString(msg.Content) {
		var text string
		if json.Unmarshal(msg.Content, &text) == nil {
			tokens += piTextTokens(text)
		}
		return tokens
	}
	for _, block := range piProjectedBlocks(msg, vision) {
		switch block.Type {
		case "text":
			tokens += piTextTokens(block.Text)
		case "image":
			tokens += piEstimatedImageChars / 4
		case "thinking":
			tokens += piTextTokens(block.Thinking)
		case "toolCall":
			tokens += piTextTokens(block.Name) + piTextTokens(string(block.Arguments))
		}
	}
	return tokens
}
