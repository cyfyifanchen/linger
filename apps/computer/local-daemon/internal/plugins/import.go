package plugins

import (
	"encoding/json"
	"errors"
	"io"
	"strings"
	"unicode/utf8"
)

// ImportManifest normalizes Desktop ZIP metadata without installing, probing or
// accessing credentials. Only Skill manifests and file sizes cross stdin with the manifest and icon.
func ImportManifest(r io.Reader) ([]byte, error) {
	var input struct {
		Manifest []byte
		Icon     []byte
		Skills   []struct {
			Folder   string
			Markdown []byte
			Sizes    []int64
		}
	}
	if json.NewDecoder(io.LimitReader(r, 40<<20)).Decode(&input) != nil || len(input.Skills) > maxPluginSkills {
		return nil, errors.New("invalid plugin archive metadata or too many Skills")
	}
	var spec Spec
	if input.Manifest != nil {
		var fields struct {
			Version    string                   `json:"version"`
			AllowedEnv []struct{ Secret *bool } `json:"allowed_env"`
		}
		var raw map[string]json.RawMessage
		if !utf8.Valid(input.Manifest) || json.Unmarshal(input.Manifest, &raw) != nil || json.Unmarshal(input.Manifest, &fields) != nil || json.Unmarshal(input.Manifest, &spec) != nil {
			return nil, errors.New("invalid manifest.json")
		}
		for _, key := range []string{"source", "builtin", "trusted", "credential_file"} {
			if _, ok := raw[key]; ok {
				return nil, errors.New("plugins cannot declare trust or host credential files")
			}
		}
		for _, item := range fields.AllowedEnv {
			if item.Secret == nil {
				return nil, errors.New("every allowed_env entry must declare secret")
			}
		}
		if spec.PluginVersion == "" {
			spec.PluginVersion = fields.Version
		}
	}
	for _, s := range input.Skills {
		var total int64
		for _, size := range s.Sizes {
			total += size
			if !validSkillSize(size, total) {
				return nil, errors.New("skill files must be at most 4 MiB each and 16 MiB per Skill")
			}
		}
		name, description, ok := parsePluginSkillFrontmatter(s.Markdown)
		if !ok || (s.Folder != "" && s.Folder != name) || (s.Folder == "" && (input.Manifest != nil || len(input.Skills) != 1)) {
			return nil, errors.New("each SKILL.md must be at most 64 KiB with a matching name and a description")
		}
		if input.Manifest == nil && len(spec.Skills) == 0 {
			spec.ID = strings.TrimRight(clipString(name, 32), "-")
			spec.Name, spec.Description = name, description
		}
		spec.Skills = append(spec.Skills, SkillSpec{Name: name, Description: description})
	}
	if strings.TrimSpace(spec.IconSVG) == "" {
		spec.IconSVG = string(input.Icon)
	}
	if strings.TrimSpace(spec.IconSVG) != "" && SanitizeIconSVG(spec.IconSVG) == "" {
		return nil, errors.New("invalid or unsafe plugin SVG icon")
	}
	normalized, err := normalizeLocalSpec(spec, nil)
	if err != nil {
		return nil, err
	}
	data, err := json.MarshalIndent(normalized, "", "  ")
	if err != nil || len(data)+1 > maxManifestBytes {
		return nil, errors.New("installed manifest.json exceeds 64 KiB")
	}
	return append(data, '\n'), nil
}
