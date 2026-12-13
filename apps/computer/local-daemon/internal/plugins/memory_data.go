package plugins

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// The reference Memory server otherwise writes inside its own npm package.
// Never exclude files from the package digest to accommodate mutable data.
func isMemoryServer(c ConnectorSpec) bool {
	const pkg = "@modelcontextprotocol/server-memory"
	return c.Transport == "stdio" && (c.NPMPackage == pkg || strings.HasPrefix(c.NPMPackage, pkg+"@"))
}

func (m *Manager) preserveConnectorData(spec Spec) error {
	for _, c := range spec.Connectors {
		if isMemoryServer(c) {
			if _, err := m.memoryPath(spec, c); err != nil {
				return err
			}
		}
	}
	return nil
}

func (m *Manager) memoryPath(spec Spec, c ConnectorSpec) (string, error) {
	dir := filepath.Join(filepath.Dir(m.pluginsDir), "plugin-data")
	for _, part := range []string{"", spec.ID, c.ID} {
		dir = filepath.Join(dir, part)
		if err := privatefs.EnsureDir(dir); err != nil {
			return "", err
		}
	}
	dest := filepath.Join(dir, "memory.jsonl")
	if info, err := os.Lstat(dest); err == nil {
		if !info.Mode().IsRegular() {
			return "", errors.New("invalid graph file")
		}
		return dest, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}

	// Copy existing graph data before first use or uninstall. Keep the original
	// package intact so migration cannot silently change an approved fingerprint.
	if spec.sourcePath != filepath.Join(m.pluginsDir, spec.ID) {
		return dest, nil
	}
	root, err := os.OpenRoot(spec.sourcePath)
	if err != nil {
		return "", err
	}
	defer root.Close()
	for _, file := range []string{"memory.jsonl", "memory.json"} {
		name := filepath.Join("runtime", "node_modules", "@modelcontextprotocol", "server-memory", "dist", file)
		info, err := root.Lstat(name)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() {
			return "", fmt.Errorf("invalid legacy graph %s", file)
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
