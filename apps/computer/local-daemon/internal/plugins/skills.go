package plugins

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"gopkg.in/yaml.v3"
)

const (
	maxSkillManifestBytes = 64 * 1024
	maxPluginSkills       = 32
	maxSkillFileBytes     = 4 * 1024 * 1024
	maxSkillTotalBytes    = 16 * 1024 * 1024
)

var pluginSkillNamePattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// SkillSpec describes one Agent Skill bundled inside a local plugin directory.
type SkillSpec struct {
	Name        string `json:"name" yaml:"name"`
	Description string `json:"description" yaml:"description"`
	Directory   string `json:"-" yaml:"-"`
	HasScripts  bool   `json:"has_scripts,omitempty" yaml:"has_scripts,omitempty"`
}

func discoverPluginSkills(pluginDir string) []SkillSpec {
	skillsRoot := filepath.Join(pluginDir, "skills")
	entries, err := os.ReadDir(skillsRoot)
	if err != nil {
		return nil
	}
	var out []SkillSpec
	seen := map[string]bool{}
	for _, entry := range entries {
		if len(out) >= maxPluginSkills {
			break
		}
		name := entry.Name()
		if !entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || !pluginSkillNamePattern.MatchString(name) || len(name) > 64 {
			continue
		}
		skillDir := filepath.Join(skillsRoot, name)
		spec, ok := inspectPluginSkillDir(skillDir, name)
		if !ok || seen[spec.Name] {
			continue
		}
		seen[spec.Name] = true
		out = append(out, spec)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func inspectPluginSkillDir(skillDir, expectedName string) (SkillSpec, bool) {
	var totalBytes int64
	hasScripts := false
	safe := true
	walkErr := filepath.WalkDir(skillDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			safe = false
			return err
		}
		if d.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			safe = false
			return fs.SkipAll
		}
		if d.IsDir() {
			return nil
		}
		info, infoErr := d.Info()
		if infoErr != nil || !info.Mode().IsRegular() || info.Size() > maxSkillFileBytes {
			safe = false
			return fs.SkipAll
		}
		totalBytes += info.Size()
		if totalBytes > maxSkillTotalBytes {
			safe = false
			return fs.SkipAll
		}
		rel, relErr := filepath.Rel(skillDir, path)
		if relErr != nil {
			safe = false
			return fs.SkipAll
		}
		slashRel := filepath.ToSlash(rel)
		if strings.HasPrefix(slashRel, "scripts/") || info.Mode().Perm()&0o111 != 0 {
			hasScripts = true
		}
		return nil
	})
	if walkErr != nil || !safe {
		return SkillSpec{}, false
	}

	manifestPath := filepath.Join(skillDir, "SKILL.md")
	info, err := os.Lstat(manifestPath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxSkillManifestBytes {
		return SkillSpec{}, false
	}
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return SkillSpec{}, false
	}
	parsedName, description, ok := parsePluginSkillFrontmatter(raw)
	if !ok || parsedName != expectedName {
		return SkillSpec{}, false
	}
	return SkillSpec{
		Name:        parsedName,
		Description: clipString(description, 1024),
		Directory:   skillDir,
		HasScripts:  hasScripts,
	}, true
}

func parsePluginSkillFrontmatter(raw []byte) (name, description string, ok bool) {
	text := strings.ReplaceAll(string(raw), "\r\n", "\n")
	if !strings.HasPrefix(text, "---\n") {
		return "", "", false
	}
	end := strings.Index(text[4:], "\n---\n")
	if end < 0 && strings.HasSuffix(text, "\n---") {
		end = len(text) - 4 - len("\n---")
	}
	if end <= 0 {
		return "", "", false
	}
	var meta struct {
		Name        string `yaml:"name"`
		Description string `yaml:"description"`
	}
	if err := yaml.Unmarshal([]byte(text[4:4+end]), &meta); err != nil {
		return "", "", false
	}
	name = strings.TrimSpace(meta.Name)
	description = strings.TrimSpace(meta.Description)
	if !pluginSkillNamePattern.MatchString(name) || len(name) > 64 || description == "" {
		return "", "", false
	}
	return name, description, true
}

func (m *Manager) activeSkillsDir() string {
	if m == nil || strings.TrimSpace(m.pluginsDir) == "" || !filepath.IsAbs(m.pluginsDir) {
		return ""
	}
	return filepath.Join(filepath.Dir(m.pluginsDir), "active-skills")
}

// ActiveSkills reads the last reconciled index without traversing the filesystem during a turn.
func (m *Manager) ActiveSkills() provider.PluginSkills {
	if current := m.skillIndex.Load(); current != nil {
		return *current
	}
	return provider.PluginSkills{}
}

// syncActiveSkills runs under writeMu. Only published directories enter the
// Agent prompt and the Computer inventory. Plugin IDs break name ties.
func (m *Manager) syncActiveSkills(resolved map[string]resolvedPlugin, allowUnverified bool) map[string][]SkillSpec {
	mounted := map[string][]SkillSpec{}
	root := m.activeSkillsDir()
	if root == "" {
		return mounted
	}
	desired := map[string]SkillSpec{}
	owners := map[string]string{}
	for _, item := range resolved {
		if !item.diagnostic.Enabled {
			continue
		}
		for _, skill := range item.spec.Skills {
			if skill.Directory == "" || !pluginSkillNamePattern.MatchString(skill.Name) || (skill.HasScripts && !allowUnverified) {
				continue
			}
			if id := owners[skill.Name]; id == "" || item.spec.ID < id {
				desired[skill.Name] = skill
				owners[skill.Name] = item.spec.ID
			}
		}
	}
	previous := m.activeSkillDigests
	m.activeSkillDigests = map[string]string{}
	if len(desired) == 0 {
		m.skillIndex.Store(nil)
		if err := os.RemoveAll(root); err != nil {
			slog.Warn("local_plugin.skill_cleanup_failed", "error", err)
		}
		return mounted
	}
	if err := privatefs.EnsureDir(root); err != nil {
		slog.Warn("local_plugin.skill_root_failed", "error", err)
		m.skillIndex.Store(nil)
		return mounted
	}
	names := make([]string, 0, len(desired))
	for name := range desired {
		names = append(names, name)
	}
	sort.Strings(names)
	var lines []string
	digest := sha256.New()
	for _, name := range names {
		skill := desired[name]
		dest := filepath.Join(root, name)
		id := owners[name]
		hash, err := digestPluginTree(skill.Directory)
		if err == nil {
			info, statErr := os.Lstat(filepath.Join(dest, "SKILL.md"))
			if previous[name] != hash || statErr != nil || !info.Mode().IsRegular() {
				err = publishSkill(root, skill.Directory, dest)
			}
		}
		if err != nil {
			slog.Warn("local_plugin.skill_mount_failed", "plugin_id", id, "skill", name, "error", err)
			continue
		}
		m.activeSkillDigests[name] = hash
		mounted[id] = append(mounted[id], skill)
		_, _ = fmt.Fprintf(digest, "%s:%s:%s\n", id, name, hash)
		lines = append(lines, "- "+name+" ("+filepath.Join(dest, "SKILL.md")+")")
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		slog.Warn("local_plugin.skill_read_failed", "error", err)
	}
	for _, entry := range entries {
		if _, ok := m.activeSkillDigests[entry.Name()]; !ok {
			if err := os.RemoveAll(filepath.Join(root, entry.Name())); err != nil {
				slog.Warn("local_plugin.skill_cleanup_failed", "error", err)
			}
		}
	}
	if len(lines) == 0 {
		m.skillIndex.Store(nil)
	} else {
		m.skillIndex.Store(&provider.PluginSkills{Root: root, Prompt: "<plugin_skills>\nRead the matching SKILL.md when a user invokes /<skill-name>:\n" + strings.Join(lines, "\n") + "\n</plugin_skills>", Digest: hex.EncodeToString(digest.Sum(nil))})
	}
	return mounted
}

func publishSkill(root, source, dest string) error {
	stage, err := os.MkdirTemp(root, ".mount-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	if err := copySkillTree(source, stage); err != nil {
		return err
	}
	if err := os.RemoveAll(dest); err != nil {
		return err
	}
	return os.Rename(stage, dest)
}

func digestPluginTree(srcRoot string) (string, error) {
	h := sha256.New()
	err := filepath.WalkDir(srcRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, relErr := filepath.Rel(srcRoot, path)
		if relErr != nil || rel == "." {
			return relErr
		}
		slashRel := filepath.ToSlash(rel)
		if d.Type()&os.ModeSymlink != 0 {
			// npm builds .bin links. Bind consent to the target without walking it.
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			_, _ = fmt.Fprintf(h, "L:%s\x00%s\x00", slashRel, target)
			return nil
		}
		if d.IsDir() {
			_, _ = fmt.Fprintf(h, "D:%s\x00", slashRel)
			return nil
		}
		info, infoErr := d.Info()
		if infoErr != nil || !info.Mode().IsRegular() {
			return infoErr
		}
		file, readErr := os.Open(path)
		if readErr != nil {
			return readErr
		}
		defer file.Close()
		execBit := 0
		if info.Mode().Perm()&0o111 != 0 {
			execBit = 1
		}
		_, _ = fmt.Fprintf(h, "F:%s:%d:%d\x00", slashRel, execBit, info.Size())
		if _, err := io.Copy(h, file); err != nil {
			return err
		}
		_, _ = h.Write([]byte{0})
		return nil
	})
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func copySkillTree(srcRoot, dstRoot string) error {
	if err := privatefs.EnsureDir(dstRoot); err != nil {
		return err
	}
	return filepath.WalkDir(srcRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		rel, relErr := filepath.Rel(srcRoot, path)
		if relErr != nil || rel == "." {
			return relErr
		}
		target := filepath.Join(dstRoot, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		info, infoErr := d.Info()
		if infoErr != nil || !info.Mode().IsRegular() {
			return infoErr
		}
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		mode := os.FileMode(0o600)
		if info.Mode().Perm()&0o111 != 0 {
			mode = 0o700
		}
		if writeErr := os.WriteFile(target, data, mode); writeErr != nil {
			return writeErr
		}
		return os.Chmod(target, mode)
	})
}
