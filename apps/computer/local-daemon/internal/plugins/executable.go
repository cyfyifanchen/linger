package plugins

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func findPluginExecutable(spec Spec, pluginsDir string, env map[string]string) (entryPath, resolvedPath string, modUnixNs int64) {
	return findCommandExecutable(spec.Command, spec.ID, pluginsDir, env, spec.Source != "builtin")
}

func findCommandExecutable(rawCommand, pluginID, pluginsDir string, env map[string]string, allowBundledBin bool) (entryPath, resolvedPath string, modUnixNs int64) {
	if entry, resolved, mod := provider.ResolvePluginExecutable(rawCommand, env); resolved != "" {
		return entry, resolved, mod
	}
	command := strings.TrimSpace(rawCommand)
	if command == "" || filepath.IsAbs(command) || strings.TrimSpace(pluginsDir) == "" || !filepath.IsAbs(pluginsDir) {
		return "", "", 0
	}
	pluginDir := filepath.Join(pluginsDir, pluginID)
	var candidates []string
	if runtime.GOOS == "windows" {
		if allowBundledBin {
			candidates = append(candidates,
				filepath.Join(pluginDir, "bin", command+".exe"),
				filepath.Join(pluginDir, "bin", command+".cmd"),
				filepath.Join(pluginDir, "bin", command),
			)
		}
		candidates = append(candidates,
			filepath.Join(pluginDir, "runtime", "node_modules", ".bin", command+".cmd"),
			filepath.Join(pluginDir, "runtime", "node_modules", ".bin", command+".exe"),
			filepath.Join(pluginDir, "runtime", "node_modules", ".bin", command),
		)
	} else {
		if allowBundledBin {
			candidates = append(candidates, filepath.Join(pluginDir, "bin", command))
		}
		candidates = append(candidates, filepath.Join(pluginDir, "runtime", "node_modules", ".bin", command))
	}
	root, err := filepath.EvalSymlinks(pluginDir)
	if err != nil {
		return "", "", 0
	}
	for _, candidate := range candidates {
		resolved, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(root, resolved)
		if err != nil || !filepath.IsLocal(rel) {
			continue
		}
		info, statErr := os.Stat(resolved)
		if statErr != nil || !info.Mode().IsRegular() {
			continue
		}
		if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
			continue
		}
		return candidate, resolved, info.ModTime().UnixNano()
	}
	return "", "", 0
}

func augmentPluginRuntimeEnv(baseEnv map[string]string) map[string]string {
	env := map[string]string{}
	for _, key := range []string{"PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "SystemRoot", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "PATHEXT", "WINDIR"} {
		if value := baseEnv[key]; value != "" {
			env[key] = value
		}
	}
	toolsNode := strings.TrimSpace(baseEnv["LINGER_TOOLS_NODE_PATH"])
	if filepath.IsAbs(toolsNode) {
		if info, err := os.Stat(toolsNode); err == nil && info.Mode().IsRegular() {
			nodeDir := filepath.Dir(toolsNode)
			entries := filepath.SplitList(env["PATH"])
			if !slices.Contains(entries, nodeDir) {
				if env["PATH"] == "" {
					env["PATH"] = nodeDir
				} else {
					env["PATH"] = env["PATH"] + string(os.PathListSeparator) + nodeDir
				}
			}
		}
	}
	return env
}

func digestEnvForPlugin(spec Spec, env map[string]string) string {
	h := sha256.New()
	for _, item := range spec.AllowedEnv {
		_, _ = h.Write([]byte(item.Key))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(env[item.Key]))
		_, _ = h.Write([]byte{0})
	}
	if info := spec.localCredential(env); info != nil {
		_, _ = fmt.Fprintf(h, "credential:%d:%d\x00", info.Size(), info.ModTime().UnixNano())
	}
	return hex.EncodeToString(h.Sum(nil))
}
