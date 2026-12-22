package native

import (
	"cmp"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	piMaxDiscoveredSkillViews       = 64
	piMaxDiscoveredSkillSignatures  = 8
	piLegacyLocalPrefix             = "localmodels-library/"
	piLocalProviderPrefix           = "localmodels-lib-"
	pinnedMinimalSkillsFileVersion  = 1
	pinnedMinimalSkillsMaxFileBytes = 1 << 20
)

// PiSkillEntry holds one skill directory name and its compact inline routing
// hint parsed from SKILL.md frontmatter.
type PiSkillEntry struct {
	Name string `json:"name"`
	Hint string `json:"hint,omitempty"`
}

type pinnedMinimalSkillsFile struct {
	Version int                       `json:"version"`
	ByModel map[string][]PiSkillEntry `json:"by_model"`
}

// PinnedMinimalSkillsCache stores the minimal-tier Pi skill entries pinned
// during prefix warm-up, keyed by normalized Pi model ID with monotonic
// generation fencing against superseded or invalidated warm-ups. Callers
// bracket a warm-up with Reserve, ClearIfGen, and Commit, and clear stale
// models via Invalidate or InvalidateAll. When backed by a path, ClearIfGen
// (when removing a recorded pin), Commit, Invalidate, and InvalidateAll persist
// the latest state atomically via privatefs so Daemon restarts keep PolyStrata
// RAM pins aligned.
type PinnedMinimalSkillsCache struct {
	mu           sync.RWMutex
	nextGen      uint64
	genBy        map[string]uint64
	byModel      map[string][]PiSkillEntry
	stateRev     uint64
	path         string
	persistMu    sync.Mutex
	persistedRev uint64
}

// NewPinnedMinimalSkillsCache returns an empty in-memory PinnedMinimalSkillsCache.
func NewPinnedMinimalSkillsCache() *PinnedMinimalSkillsCache {
	return &PinnedMinimalSkillsCache{
		genBy:   make(map[string]uint64),
		byModel: make(map[string][]PiSkillEntry),
	}
}

// NewPinnedMinimalSkillsCacheWithPath returns a PinnedMinimalSkillsCache backed
// by path. Any existing valid JSON snapshot is loaded best-effort; missing or
// corrupt files are ignored so startup never fails.
func NewPinnedMinimalSkillsCacheWithPath(path string) *PinnedMinimalSkillsCache {
	cache := NewPinnedMinimalSkillsCache()
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return cache
	}
	cache.path = trimmed
	if loaded, err := loadPinnedMinimalSkillsFile(trimmed); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			slog.Debug("pi.pinned_minimal_skills_load_ignored", "path", trimmed, "error", err)
		}
	} else {
		cache.byModel = loaded
	}
	return cache
}

func sanitizePinnedMinimalSkillsEntries(entries []PiSkillEntry) []PiSkillEntry {
	if len(entries) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(entries))
	valid := make([]PiSkillEntry, 0, len(entries))
	for _, entry := range entries {
		name := strings.TrimSpace(entry.Name)
		if name == "" {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		valid = append(valid, PiSkillEntry{Name: name, Hint: entry.Hint})
	}
	if len(valid) == 0 {
		return nil
	}
	return valid
}

func loadPinnedMinimalSkillsFile(path string) (map[string][]PiSkillEntry, error) {
	data, err := privatefs.ReadFile(path, pinnedMinimalSkillsMaxFileBytes)
	if err != nil {
		return nil, err
	}
	var payload pinnedMinimalSkillsFile
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}
	if payload.Version != pinnedMinimalSkillsFileVersion {
		return nil, errors.New("unsupported pinned minimal skills version")
	}
	loaded := make(map[string][]PiSkillEntry, len(payload.ByModel))
	for model, entries := range payload.ByModel {
		key := normalizePinnedMinimalSkillsModelKey(model)
		if key == "" {
			continue
		}
		if valid := sanitizePinnedMinimalSkillsEntries(entries); len(valid) > 0 {
			loaded[key] = valid
		}
	}
	return loaded, nil
}

func writePinnedMinimalSkillsFile(path string, snapshot map[string][]PiSkillEntry) error {
	encoded, err := json.Marshal(pinnedMinimalSkillsFile{
		Version: pinnedMinimalSkillsFileVersion,
		ByModel: snapshot,
	})
	if err != nil {
		return err
	}
	return privatefs.WriteFile(path, encoded, false)
}

// persistLatest snapshots the latest in-memory map under persistMu -> mu.RLock
// and atomically replaces the backing file so concurrent mutations never write
// an older state over a newer one.
func (c *PinnedMinimalSkillsCache) persistLatest() {
	if c == nil || c.path == "" {
		return
	}
	c.persistMu.Lock()
	defer c.persistMu.Unlock()

	c.mu.RLock()
	rev := c.stateRev
	if rev <= c.persistedRev {
		c.mu.RUnlock()
		return
	}
	snapshot := make(map[string][]PiSkillEntry, len(c.byModel))
	for model, entries := range c.byModel {
		if len(entries) > 0 {
			snapshot[model] = slices.Clone(entries)
		}
	}
	c.mu.RUnlock()

	if err := writePinnedMinimalSkillsFile(c.path, snapshot); err != nil {
		slog.Debug("pi.pinned_minimal_skills_save_failed", "path", c.path, "error", err)
		return
	}
	c.persistedRev = rev
}

func normalizePinnedMinimalSkillsModelKey(model string) string {
	trimmed := strings.TrimSpace(model)
	if rest, ok := strings.CutPrefix(trimmed, piLegacyLocalPrefix); ok && strings.HasPrefix(rest, piLocalProviderPrefix) {
		return rest
	}
	return trimmed
}

// Reserve advances the generation fence for model without clearing or
// persisting any currently recorded pin, returning the generation token that
// ClearIfGen and Commit must present.
func (c *PinnedMinimalSkillsCache) Reserve(model string) uint64 {
	if c == nil {
		return 0
	}
	key := normalizePinnedMinimalSkillsModelKey(model)
	if key == "" {
		return 0
	}
	c.mu.Lock()
	if c.genBy == nil {
		c.genBy = make(map[string]uint64)
	}
	c.nextGen++
	gen := c.nextGen
	c.genBy[key] = gen
	c.mu.Unlock()
	return gen
}

// ClearIfGen removes any recorded pin for model (persisting the removal when
// backed by disk) only if gen is still the active generation for model.
func (c *PinnedMinimalSkillsCache) ClearIfGen(model string, gen uint64) bool {
	if c == nil || gen == 0 {
		return false
	}
	key := normalizePinnedMinimalSkillsModelKey(model)
	if key == "" {
		return false
	}
	c.mu.Lock()
	if c.genBy[key] != gen {
		c.mu.Unlock()
		return false
	}
	_, hadEntry := c.byModel[key]
	if hadEntry {
		delete(c.byModel, key)
		c.stateRev++
	}
	c.mu.Unlock()
	if hadEntry {
		c.persistLatest()
	}
	return true
}

// Commit stores a defensive copy of entries for model (or clears it when
// entries is empty) only if gen is still the active generation for model.
func (c *PinnedMinimalSkillsCache) Commit(model string, gen uint64, entries []PiSkillEntry) bool {
	if c == nil || gen == 0 {
		return false
	}
	key := normalizePinnedMinimalSkillsModelKey(model)
	if key == "" {
		return false
	}
	sanitized := sanitizePinnedMinimalSkillsEntries(entries)
	c.mu.Lock()
	if c.genBy[key] != gen {
		c.mu.Unlock()
		return false
	}
	changed := false
	if len(sanitized) == 0 {
		if _, hadEntry := c.byModel[key]; hadEntry {
			delete(c.byModel, key)
			changed = true
		}
	} else {
		if c.byModel == nil {
			c.byModel = make(map[string][]PiSkillEntry)
		}
		c.byModel[key] = sanitized
		changed = true
	}
	if changed {
		c.stateRev++
	}
	c.mu.Unlock()
	if changed {
		c.persistLatest()
	}
	return true
}

// Invalidate clears any pinned entries for model and advances its generation
// fence so any in-flight warm-up for model cannot commit stale entries.
func (c *PinnedMinimalSkillsCache) Invalidate(model string) {
	if c == nil {
		return
	}
	key := normalizePinnedMinimalSkillsModelKey(model)
	if key == "" {
		return
	}
	c.mu.Lock()
	if c.genBy == nil {
		c.genBy = make(map[string]uint64)
	}
	c.nextGen++
	c.genBy[key] = c.nextGen
	_, hadEntry := c.byModel[key]
	if hadEntry {
		delete(c.byModel, key)
		c.stateRev++
	}
	c.mu.Unlock()
	if hadEntry {
		c.persistLatest()
	}
}

// InvalidateAll clears every pinned entry and fences every in-flight Reserve
// across all models so none can commit stale entries.
func (c *PinnedMinimalSkillsCache) InvalidateAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.nextGen++
	clear(c.genBy)
	hadEntries := len(c.byModel) > 0
	if hadEntries {
		clear(c.byModel)
		c.stateRev++
	}
	c.mu.Unlock()
	if hadEntries {
		c.persistLatest()
	}
}

// Get returns a defensive copy of the pinned minimal skill entries for model,
// or nil when none are recorded.
func (c *PinnedMinimalSkillsCache) Get(model string) []PiSkillEntry {
	if c == nil {
		return nil
	}
	key := normalizePinnedMinimalSkillsModelKey(model)
	if key == "" {
		return nil
	}
	c.mu.RLock()
	entries := c.byModel[key]
	c.mu.RUnlock()
	if len(entries) == 0 {
		return nil
	}
	return slices.Clone(entries)
}

// SplitPinnedPiMinimalSkills verifies that every pinned entry exists in
// dir/.agents/skills with an identical Hint byte for byte. When every pinned
// entry matches, it returns the pinned <skills> block, an optional
// <additional-skills> block for remaining workspace skills, and matched=true.
func SplitPinnedPiMinimalSkills(dir string, pinned []PiSkillEntry) (prefixBlock, extraBlock string, matched bool) {
	if len(pinned) == 0 {
		return "", "", false
	}
	actual := ReadPiMinimalSkills(dir)
	if len(actual) == 0 {
		return "", "", false
	}
	actualByName := make(map[string]string, len(actual))
	for _, entry := range actual {
		actualByName[entry.Name] = entry.Hint
	}
	pinnedNames := make(map[string]struct{}, len(pinned))
	for _, entry := range pinned {
		if entry.Name == "" {
			return "", "", false
		}
		if _, dup := pinnedNames[entry.Name]; dup {
			return "", "", false
		}
		hint, ok := actualByName[entry.Name]
		if !ok || hint != entry.Hint {
			return "", "", false
		}
		pinnedNames[entry.Name] = struct{}{}
	}
	var extra []PiSkillEntry
	for _, entry := range actual {
		if _, isPinned := pinnedNames[entry.Name]; !isPinned {
			extra = append(extra, entry)
		}
	}
	return FormatPiMinimalSkillIndex(pinned), FormatPiAdditionalSkillIndex(extra), true
}

type discoveredSkillView struct {
	viewName string
	modTime  time.Time
	skills   []PiSkillEntry
}

// DiscoverCommonMinimalSkills inspects materialized context-view workspaces
// under contextViewsDir and returns the shared minimal skill entries sorted by
// Name ascending with hints taken from the most recently modified qualifying
// view. Symlinks and non-regular files are ignored.
func DiscoverCommonMinimalSkills(contextViewsDir string) []PiSkillEntry {
	root := strings.TrimSpace(contextViewsDir)
	if root == "" {
		return nil
	}
	views := scanCandidateMinimalSkillViews(root)
	if len(views) == 0 {
		return nil
	}
	return selectCommonMinimalSkills(views)
}

func scanCandidateMinimalSkillViews(root string) []discoveredSkillView {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	type candidateView struct {
		viewName     string
		workspaceDir string
		dirModTime   time.Time
	}
	var candidates []candidateView
	for _, entry := range entries {
		viewName := entry.Name()
		if strings.HasPrefix(viewName, ".") || entry.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || !entry.IsDir() {
			continue
		}
		viewDir := filepath.Join(root, viewName)
		if _, ok := lstatNonSymlinkDir(viewDir); !ok {
			continue
		}
		workspaceDir := filepath.Join(viewDir, "workspace")
		if _, ok := lstatNonSymlinkDir(workspaceDir); !ok {
			continue
		}
		agentsDir := filepath.Join(workspaceDir, ".agents")
		if _, ok := lstatNonSymlinkDir(agentsDir); !ok {
			continue
		}
		skillsDirInfo, ok := lstatNonSymlinkDir(filepath.Join(agentsDir, "skills"))
		if !ok {
			continue
		}
		candidates = append(candidates, candidateView{
			viewName:     viewName,
			workspaceDir: workspaceDir,
			dirModTime:   skillsDirInfo.ModTime(),
		})
	}
	if len(candidates) == 0 {
		return nil
	}
	slices.SortFunc(candidates, func(a, b candidateView) int {
		if !a.dirModTime.Equal(b.dirModTime) {
			if a.dirModTime.After(b.dirModTime) {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.viewName, b.viewName)
	})

	views := make([]discoveredSkillView, 0, min(len(candidates), piMaxDiscoveredSkillViews))
	for _, candidate := range candidates {
		if len(views) >= piMaxDiscoveredSkillViews {
			break
		}
		skills, modTime := readPiMinimalSkillsWithModTime(candidate.workspaceDir)
		if len(skills) == 0 {
			continue
		}
		views = append(views, discoveredSkillView{
			viewName: candidate.viewName,
			modTime:  modTime,
			skills:   skills,
		})
	}
	if len(views) == 0 {
		return nil
	}
	slices.SortFunc(views, func(a, b discoveredSkillView) int {
		if !a.modTime.Equal(b.modTime) {
			if a.modTime.After(b.modTime) {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.viewName, b.viewName)
	})
	return views
}

func selectCommonMinimalSkills(views []discoveredSkillView) []PiSkillEntry {
	type skillSignature struct {
		names []string
		set   map[string]struct{}
	}
	seenSignatures := make(map[string]struct{})
	signatures := make([]skillSignature, 0, piMaxDiscoveredSkillSignatures)
	for _, view := range views {
		if len(signatures) >= piMaxDiscoveredSkillSignatures {
			break
		}
		names := make([]string, len(view.skills))
		for i, skill := range view.skills {
			names[i] = skill.Name
		}
		sigKey := strings.Join(names, "\x00")
		if _, dup := seenSignatures[sigKey]; dup {
			continue
		}
		seenSignatures[sigKey] = struct{}{}
		nameSet := make(map[string]struct{}, len(names))
		for _, name := range names {
			nameSet[name] = struct{}{}
		}
		signatures = append(signatures, skillSignature{
			names: names,
			set:   nameSet,
		})
	}

	maxCount := 0
	for _, sig := range signatures {
		if len(sig.names) > maxCount {
			maxCount = len(sig.names)
		}
	}
	if maxCount == 0 {
		return nil
	}
	minCount := (maxCount + 1) / 2
	var common map[string]struct{}
	for _, sig := range signatures {
		if len(sig.names) < minCount {
			continue
		}
		if common == nil {
			common = make(map[string]struct{}, len(sig.names))
			for _, name := range sig.names {
				common[name] = struct{}{}
			}
			continue
		}
		for name := range common {
			if _, ok := sig.set[name]; !ok {
				delete(common, name)
			}
		}
	}
	if len(common) == 0 {
		return nil
	}

	// Only qualifying views (skill count >= minCount) contribute hints so a
	// newer stripped-down outlier view cannot poison standard hints.
	newestHint := make(map[string]string, len(common))
	for _, view := range views {
		if len(view.skills) < minCount {
			continue
		}
		for _, skill := range view.skills {
			if _, wanted := common[skill.Name]; !wanted {
				continue
			}
			if _, seen := newestHint[skill.Name]; !seen {
				newestHint[skill.Name] = skill.Hint
			}
		}
		if len(newestHint) == len(common) {
			break
		}
	}

	resultNames := make([]string, 0, len(common))
	for name := range common {
		resultNames = append(resultNames, name)
	}
	slices.Sort(resultNames)
	result := make([]PiSkillEntry, len(resultNames))
	for i, name := range resultNames {
		result[i] = PiSkillEntry{Name: name, Hint: newestHint[name]}
	}
	return result
}
