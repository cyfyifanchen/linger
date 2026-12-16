package plugins

import (
	"crypto/sha256"
	"encoding/hex"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func (spec Spec) findCommandExecutable(rawCommand string, env map[string]string) (entryPath, resolvedPath string, modUnixNs int64) {
	if entry, resolved, mod := spec.bundledExecutable(rawCommand); resolved != "" {
		return entry, resolved, mod
	}
	return provider.ResolvePluginExecutable(rawCommand, env)
}

func (spec Spec) bundledExecutable(rawCommand string) (entryPath, resolvedPath string, modUnixNs int64) {
	// Only a directory manifest covers its adjacent binaries in the fingerprint.
	pluginDir := spec.sourcePath
	command := strings.TrimSpace(rawCommand)
	if command == "" || filepath.IsAbs(command) || !filepath.IsAbs(pluginDir) || filepath.Base(pluginDir) != spec.ID {
		return "", "", 0
	}
	root, err := filepath.EvalSymlinks(pluginDir)
	if err != nil {
		return "", "", 0
	}
	directories := []string{filepath.Join(pluginDir, "bin"), filepath.Join(pluginDir, "runtime", "node_modules", ".bin")}
	suffixes := []string{""}
	if runtime.GOOS == "windows" {
		suffixes = []string{".exe", ".cmd", ""}
	}
	for _, dir := range directories {
		for _, suffix := range suffixes {
			candidate := filepath.Join(dir, command+suffix)
			resolved, err := filepath.EvalSymlinks(candidate)
			if err != nil {
				continue
			}
			rel, err := filepath.Rel(root, resolved)
			if err != nil || !filepath.IsLocal(rel) || dependencyCachePath(filepath.ToSlash(rel)) {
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
	}
	return "", "", 0
}

func augmentPluginRuntimeEnv(baseEnv map[string]string) map[string]string {
	// Keep generated Python bytecode out of reviewed package directories.
	env := map[string]string{"PYTHONDONTWRITEBYTECODE": "1"}
	for _, key := range []string{"PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "SystemRoot", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "PATHEXT", "WINDIR"} {
		if value := baseEnv[key]; value != "" {
			env[key] = value
		}
	}
	// Do not forward proxy credentials or arbitrary host environment variables.
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"} {
		raw := baseEnv[key]
		if raw == "" {
			continue
		}
		proxy, err := url.Parse(raw)
		if err == nil && proxy.Hostname() != "" && proxy.User == nil && proxy.RawQuery == "" && proxy.Fragment == "" && (proxy.Path == "" || proxy.Path == "/") && slices.Contains([]string{"http", "https", "socks5", "socks5h"}, proxy.Scheme) {
			env[key] = raw
		}
	}
	for _, key := range []string{"NO_PROXY", "no_proxy"} {
		if value := baseEnv[key]; value != "" {
			env[key] = value
		}
	}
	if runtime.GOOS == "linux" {
		for _, key := range []string{"DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY"} {
			if value := baseEnv[key]; value != "" {
				env[key] = value
			}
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
	return hex.EncodeToString(h.Sum(nil))
}
