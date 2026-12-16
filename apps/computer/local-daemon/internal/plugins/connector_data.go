package plugins

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// ConnectorDataFile gives a stdio server a private file outside the immutable bundle.
type ConnectorDataFile struct {
	Env         string   `json:"env" yaml:"env"`
	Name        string   `json:"name" yaml:"name"`
	LegacyFiles []string `json:"legacy_files,omitempty" yaml:"legacy_files,omitempty"`
}

var dataFileName = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9._-]{0,62}[a-zA-Z0-9_-])?$`)

var reservedDataName = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)`)

var legacyPathPart = regexp.MustCompile(`^[a-zA-Z0-9@_-][a-zA-Z0-9@_.~-]*$`)

func (f ConnectorDataFile) valid() bool {
	if IsForbiddenEnvKey(f.Env) || !dataFileName.MatchString(f.Name) || reservedDataName.MatchString(f.Name) || !filepath.IsLocal(f.Name) || len(f.LegacyFiles) > 8 {
		return false
	}
	for _, file := range f.LegacyFiles {
		if len(file) > 512 || !filepath.IsLocal(file) {
			return false
		}
		for part := range strings.SplitSeq(file, "/") {
			if !legacyPathPart.MatchString(part) {
				return false
			}
		}
	}
	return true
}

func (m *Manager) preserveConnectorData(spec Spec) error {
	for _, c := range spec.Connectors {
		if c.DataFile != nil && len(c.DataFile.LegacyFiles) > 0 {
			if _, err := m.connectorDataPath(spec, c); err != nil {
				return err
			}
		}
	}
	return nil
}

func (m *Manager) connectorDataPath(spec Spec, c ConnectorSpec) (string, error) {
	dir := filepath.Join(filepath.Dir(m.pluginsDir), "plugin-data")
	for _, part := range []string{"", spec.ID, c.ID} {
		dir = filepath.Join(dir, part)
		if err := privatefs.EnsureDir(dir); err != nil {
			return "", err
		}
	}
	dest := filepath.Join(dir, c.DataFile.Name)
	if info, err := os.Lstat(dest); err == nil {
		if !info.Mode().IsRegular() {
			return "", errors.New("invalid connector data file")
		}
		return dest, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}

	// Keep the reviewed tree intact and never replace data from a newer install.
	if len(c.DataFile.LegacyFiles) == 0 || spec.sourcePath != filepath.Join(m.pluginsDir, spec.ID) {
		return dest, nil
	}
	root, err := os.OpenRoot(spec.sourcePath)
	if err != nil {
		return "", err
	}
	defer root.Close()
	for _, file := range c.DataFile.LegacyFiles {
		name := filepath.FromSlash(file)
		info, err := root.Lstat(name)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() {
			return "", fmt.Errorf("invalid legacy data file %s", file)
		}
		src, err := root.Open(name)
		if err != nil {
			return "", err
		}
		defer src.Close()
		stage, err := os.CreateTemp(dir, ".migrate-*")
		if err != nil {
			return "", err
		}
		defer os.Remove(stage.Name())
		_, err = io.Copy(stage, src)
		if err == nil {
			err = stage.Sync()
		}
		closeErr := stage.Close()
		if err != nil {
			return "", err
		}
		if closeErr != nil {
			return "", closeErr
		}
		if err = os.Link(stage.Name(), dest); err != nil && !errors.Is(err, os.ErrExist) {
			return "", err
		}
		break
	}
	return dest, nil
}
