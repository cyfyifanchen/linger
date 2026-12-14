package plugins

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// ConnectorDataFile gives a stdio server a private file outside the immutable bundle.
type ConnectorDataFile struct {
	Env  string `json:"env" yaml:"env"`
	Name string `json:"name" yaml:"name"`
}

var dataFileName = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9._-]{0,62}[a-zA-Z0-9_-])?$`)

func (f ConnectorDataFile) valid() bool {
	return !IsForbiddenEnvKey(f.Env) && dataFileName.MatchString(f.Name) && filepath.IsLocal(f.Name)
}

func (m *Manager) preserveConnectorData(spec Spec) error {
	for _, c := range spec.Connectors {
		if c.DataFile != nil && catalog.migration(c.NPMPackage) != nil {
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

	// Only the host catalog may select legacy files. Do not change the
	// package fingerprint or replace a newer file on reinstall.
	rule := catalog.migration(c.NPMPackage)
	if rule == nil || *c.DataFile != rule.DataFile {
		return dest, nil
	}
	if spec.sourcePath != filepath.Join(m.pluginsDir, spec.ID) {
		return dest, nil
	}
	root, err := os.OpenRoot(spec.sourcePath)
	if err != nil {
		return "", err
	}
	defer root.Close()
	for _, file := range rule.LegacyFiles {
		name := filepath.Join("runtime", "node_modules", rule.Package, file)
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
