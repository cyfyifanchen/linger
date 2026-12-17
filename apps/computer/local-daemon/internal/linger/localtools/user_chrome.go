package localtools

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

// childEnvironmentKeys are the only variables browser and desktop children
// inherit. Windows needs its folder variables: Playwright locates chrome.exe
// and Node resolves system paths through them.
var childEnvironmentKeys = []string{"HOME", "USER", "PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "XDG_RUNTIME_DIR",
	"DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_TYPE",
	"USERPROFILE", "USERNAME", "LOCALAPPDATA", "APPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA",
	"SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "HOMEDRIVE", "HOMEPATH"}

// ChildEnvironment filters source to the OS and display variables browser and
// desktop child processes need, omitting ambient secrets and proxy overrides.
func ChildEnvironment(source map[string]string) []string {
	return childEnvironment(source)
}

func childEnvironment(source map[string]string) []string {
	var result []string
	for _, key := range childEnvironmentKeys {
		for name, value := range source {
			// Windows variable names are case-insensitive: ProgramFiles, Path.
			if value != "" && (name == key || (runtime.GOOS == "windows" && strings.EqualFold(name, key))) {
				result = append(result, name+"="+value)
				break
			}
		}
	}
	return result
}

func environmentValue(env []string, key string) string {
	for _, entry := range env {
		name, value, _ := strings.Cut(entry, "=")
		if name == key || (runtime.GOOS == "windows" && strings.EqualFold(name, key)) {
			return value
		}
	}
	return ""
}

// chromeExecutable returns the installed Google Chrome. The Agent profile and
// the extension connection both use it; neither downloads a browser.
func chromeExecutable(env []string) string {
	chrome, _ := BrowserCandidates(runtime.GOOS, env)
	return firstFile(chrome)
}

// lingerChromiumExecutable returns Google Chrome or another Chromium-family
// browser supported by Linger's Native Messaging host manifests.
func lingerChromiumExecutable(env []string) string {
	return firstFile(ChromiumBrowserCandidates(runtime.GOOS, env))
}

// ChromiumBrowserCandidates returns, in lookup order, where Google Chrome and
// other Chromium-family browsers registered for Linger Native Messaging may be
// installed on goos.
func ChromiumBrowserCandidates(goos string, env []string) []string {
	chrome, edge := BrowserCandidates(goos, env)
	candidates := append([]string(nil), chrome...)
	switch goos {
	case "darwin":
		apps := []struct{ app, bin string }{
			{"Google Chrome Beta.app", "Google Chrome Beta"},
			{"Google Chrome Canary.app", "Google Chrome Canary"},
			{"Chromium.app", "Chromium"},
			{"Microsoft Edge.app", "Microsoft Edge"},
			{"Brave Browser.app", "Brave Browser"},
			{"Arc.app", "Arc"},
		}
		for _, entry := range apps {
			candidates = append(candidates, filepath.Join("/Applications", entry.app, "Contents", "MacOS", entry.bin))
		}
		if home := environmentValue(env, "HOME"); home != "" {
			for _, entry := range apps {
				candidates = append(candidates, filepath.Join(home, "Applications", entry.app, "Contents", "MacOS", entry.bin))
			}
		}
	case "windows":
		roots := []string{"LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432"}
		relatives := [][]string{
			{"Google", "Chrome Beta", "Application", "chrome.exe"},
			{"Google", "Chrome SxS", "Application", "chrome.exe"},
			{"BraveSoftware", "Brave-Browser", "Application", "brave.exe"},
			{"Chromium", "Application", "chrome.exe"},
		}
		for _, root := range roots {
			base := environmentValue(env, root)
			if base == "" {
				continue
			}
			for _, rel := range relatives {
				parts := append([]string{base}, rel...)
				candidates = append(candidates, filepath.Join(parts...))
			}
		}
		candidates = append(candidates, edge...)
	case "linux":
		candidates = append(candidates,
			"/usr/bin/microsoft-edge",
			"/usr/bin/microsoft-edge-stable",
			"/usr/bin/brave-browser",
			"/usr/bin/brave-browser-stable",
		)
		for _, folder := range filepath.SplitList(environmentValue(env, "PATH")) {
			if !filepath.IsAbs(folder) {
				continue
			}
			for _, name := range []string{"microsoft-edge-stable", "microsoft-edge", "brave-browser-stable", "brave-browser"} {
				candidates = append(candidates, filepath.Join(folder, name))
			}
		}
	}
	return candidates
}

// validatedBrowserExecutable returns path when it refers to an existing
// absolute executable file that is not a shell, init, test runner, or Linger
// host binary.
func validatedBrowserExecutable(path string) string {
	cleaned := strings.TrimSpace(path)
	if cleaned == "" || !filepath.IsAbs(cleaned) {
		return ""
	}
	base := strings.ToLower(filepath.Base(cleaned))
	switch base {
	case "", ".", "..",
		"go", "go.exe",
		"sh", "bash", "zsh", "fish", "dash", "csh", "tcsh",
		"launchd", "systemd", "init",
		"node", "node.exe",
		"python", "python3", "python.exe",
		"cmd.exe", "powershell.exe", "pwsh", "pwsh.exe":
		return ""
	}
	if strings.HasSuffix(base, ".test") || strings.HasSuffix(base, ".test.exe") || strings.HasPrefix(base, "linger-computer") {
		return ""
	}
	info, err := os.Stat(cleaned)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	return cleaned
}

// ManagedBrowserExecutable returns the installed Google Chrome, or Microsoft
// Edge on macOS/Windows when Chrome is absent.
func ManagedBrowserExecutable(env []string) string {
	return managedBrowserExecutable(env)
}

// DesktopSessionReady reports whether an interactive, unlocked desktop session
// is available on the current host.
func DesktopSessionReady() error {
	if err := interactiveSession(); err != nil {
		return err
	}
	return desktopReady()
}

// managedBrowserExecutable returns the browser the Agent profile runs in:
// Google Chrome, or on macOS and Windows Microsoft Edge when Chrome is not
// installed. Edge is Chromium, so it takes the same flags and CDP.
func managedBrowserExecutable(env []string) string {
	if chrome := chromeExecutable(env); chrome != "" {
		return chrome
	}
	return edgeExecutable(env)
}

// edgeExecutable returns the installed Microsoft Edge on macOS and Windows.
func edgeExecutable(env []string) string {
	_, edge := BrowserCandidates(runtime.GOOS, env)
	return firstFile(edge)
}

// BrowserCandidates returns, in lookup order, where Google Chrome and
// Microsoft Edge may be installed on goos. Edge has no Linux candidates
// because the Agent profile falls back to it only on macOS and Windows.
// doctor and the browser launch share these lists so they agree on whether
// a browser is installed.
func BrowserCandidates(goos string, env []string) (chrome, edge []string) {
	switch goos {
	case "linux":
		// Snap Chromium comes before /usr/bin/chromium-browser, which on Ubuntu
		// is a script that runs it, so its confined profile folder is chosen.
		chrome = []string{"/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/opt/google/chrome/chrome", "/snap/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser"}
		for _, folder := range filepath.SplitList(environmentValue(env, "PATH")) {
			for _, name := range []string{"google-chrome-stable", "google-chrome", "chromium", "chromium-browser"} {
				if filepath.IsAbs(folder) {
					chrome = append(chrome, filepath.Join(folder, name))
				}
			}
		}
	case "darwin":
		chrome = []string{"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}
		edge = []string{"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"}
		if home := environmentValue(env, "HOME"); home != "" {
			chrome = append(chrome, filepath.Join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"))
			edge = append(edge, filepath.Join(home, "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"))
		}
	case "windows":
		for _, root := range []string{"LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432"} {
			if base := environmentValue(env, root); base != "" {
				chrome = append(chrome, filepath.Join(base, "Google", "Chrome", "Application", "chrome.exe"))
			}
		}
		for _, root := range []string{"PROGRAMFILES(X86)", "PROGRAMFILES", "PROGRAMW6432", "LOCALAPPDATA"} {
			if base := environmentValue(env, root); base != "" {
				edge = append(edge, filepath.Join(base, "Microsoft", "Edge", "Application", "msedge.exe"))
			}
		}
	}
	return chrome, edge
}

func firstFile(candidates []string) string {
	for _, candidate := range candidates {
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
			return candidate
		}
	}
	return ""
}

func chromeUserDataDirectory(env []string) string {
	switch runtime.GOOS {
	case "darwin":
		if home := environmentValue(env, "HOME"); home != "" {
			return filepath.Join(home, "Library", "Application Support", "Google", "Chrome")
		}
	case "windows":
		if local := environmentValue(env, "LOCALAPPDATA"); local != "" {
			return filepath.Join(local, "Google", "Chrome", "User Data")
		}
	}
	return ""
}

type userChromeInstall struct{ executable, profile string }

// manyClientsExtension is the first Playwright Extension version that keeps
// several Playwright clients connected at once, each in its own tab group.
// An earlier version may drop one client when the next connects.
var manyClientsExtension = [3]int{0, 5, 0}

// extensionTakesManyClients reports whether every installed version of the
// Playwright Extension in profile is at least manyClientsExtension. Chrome may
// keep an old version folder until it restarts, so any older or unreadable
// folder counts against it.
func extensionTakesManyClients(env []string, profile string) bool {
	data := chromeUserDataDirectory(env)
	if data == "" {
		return false
	}
	entries, err := os.ReadDir(filepath.Join(data, profile, "Extensions", playwrightExtensionID))
	if err != nil {
		return false
	}
	found := false
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		version, _, _ := strings.Cut(entry.Name(), "_")
		if !versionAtLeast(version, manyClientsExtension) {
			return false
		}
		found = true
	}
	return found
}

func versionAtLeast(version string, minimum [3]int) bool {
	parts := strings.Split(version, ".")
	for i, want := range minimum {
		got := 0
		if i < len(parts) {
			var err error
			if got, err = strconv.Atoi(parts[i]); err != nil {
				return false
			}
		}
		if got != want {
			return got > want
		}
	}
	return true
}

// extensionFileAccessOff reports whether the preferences in the Chrome
// profile directory show the Playwright Extension without file access. Chrome
// rejects the extension's DOM.setFileInputFiles without it, and only the user
// can turn it on. Chrome keeps the switch, off by default, in Secure
// Preferences or Preferences. Unreadable preferences report false so that
// Chrome decides.
func extensionFileAccessOff(profileDirectory string) bool {
	return extensionFileAccessOffFor(profileDirectory, playwrightExtensionID)
}

func extensionFileAccessOffFor(profileDirectory, extensionID string) bool {
	read := false
	for _, name := range []string{"Secure Preferences", "Preferences"} {
		encoded, err := os.ReadFile(filepath.Join(profileDirectory, name))
		if err != nil {
			continue
		}
		var prefs struct {
			Extensions struct {
				Settings map[string]struct {
					AllowFileAccess *bool `json:"newAllowFileAccess"`
				} `json:"settings"`
			} `json:"extensions"`
		}
		if json.Unmarshal(encoded, &prefs) != nil {
			continue
		}
		read = true
		if setting := prefs.Extensions.Settings[extensionID].AllowFileAccess; setting != nil && *setting {
			return false
		}
	}
	return read
}

// ExtensionInstalledInProfile reports whether extensionID is installed in
// profile under Chrome's user data directory. In addition to the standard
// Extensions/<id> folder used by store installs, it inspects Preferences and
// Secure Preferences so Developer Mode unpacked extensions are detected too.
func ExtensionInstalledInProfile(data, profile, extensionID string) bool {
	if data == "" || profile == "" || extensionID == "" {
		return false
	}
	if info, err := os.Stat(filepath.Join(data, profile, "Extensions", extensionID)); err == nil && info.IsDir() {
		return true
	}
	for _, name := range []string{"Secure Preferences", "Preferences"} {
		encoded, err := os.ReadFile(filepath.Join(data, profile, name))
		if err != nil {
			continue
		}
		var prefs struct {
			Extensions struct {
				Settings map[string]struct {
					State    *int   `json:"state"`
					Location int    `json:"location"`
					Path     string `json:"path"`
				} `json:"settings"`
			} `json:"extensions"`
		}
		if json.Unmarshal(encoded, &prefs) != nil {
			continue
		}
		entry, ok := prefs.Extensions.Settings[extensionID]
		if !ok {
			continue
		}
		if entry.State != nil && *entry.State != 1 {
			continue
		}
		if entry.Path != "" || entry.Location != 0 {
			return true
		}
	}
	return false
}

// userChromeSeat names what one task holds in the owner's everyday Chrome:
// its Agent's own tabs when the extension keeps several clients, or else the
// whole profile. Tasks of one seat take turns; seats of one profile do not.
func userChromeSeat(env []string, profile, agentID string) string {
	if extensionTakesManyClients(env, profile) {
		return profile + "\x00" + agentID
	}
	return profile
}

func userChromeSeatForConnection(env []string, chrome *browserConnection, agentID string) string {
	if chrome != nil && chrome.effectiveExtensionKind() == browserExtensionLinger {
		return chrome.Profile + "\x00" + agentID
	}
	return userChromeSeat(env, chrome.Profile, agentID)
}

// findUserChrome resolves the Chrome profile with the Playwright Extension.
// The extension token belongs to one profile; Chrome opens the connect page
// in exactly that profile.
func findUserChrome(env []string, requested string) (userChromeInstall, error) {
	return findUserChromeForExtension(env, requested, playwrightExtensionID)
}

// findUserChromeForLinger resolves the Chrome profile with an installed Linger
// extension, preferring the Chrome Web Store build over the unpacked dev build.
func findUserChromeForLinger(env []string, requested string) (userChromeInstall, string, error) {
	var lastErr error
	for _, extensionID := range LingerExtensionIDs() {
		chrome, err := findUserChromeForExtension(env, requested, extensionID)
		if err == nil {
			return chrome, extensionID, nil
		}
		lastErr = err
		var browserErr *BrowserCommandError
		if errors.As(err, &browserErr) && browserErr.Code == "BROWSER_UNAVAILABLE" {
			return userChromeInstall{}, "", err
		}
	}
	return userChromeInstall{}, "", lastErr
}

// installedLingerExtensionID returns the Linger extension ID installed in
// profile (preferring the Chrome Web Store build over the unpacked dev build),
// falling back to PrimaryLingerExtensionID when none is detected on disk.
func installedLingerExtensionID(env []string, profile string) string {
	if data := chromeUserDataDirectory(env); data != "" && profile != "" {
		for _, extensionID := range LingerExtensionIDs() {
			if ExtensionInstalledInProfile(data, profile, extensionID) {
				return extensionID
			}
		}
	}
	return PrimaryLingerExtensionID()
}

func findUserChromeForExtension(env []string, requested, extensionID string) (userChromeInstall, error) {
	executable := chromeExecutable(env)
	if executable == "" {
		return userChromeInstall{}, &BrowserCommandError{"BROWSER_UNAVAILABLE", "install Google Chrome to connect the everyday browser", false}
	}
	data := chromeUserDataDirectory(env)
	installed := func(profile string) bool {
		return ExtensionInstalledInProfile(data, profile, extensionID)
	}
	extensionLabel := "Playwright Extension"
	installHint := "install the Playwright Extension in Chrome, then copy its token"
	if extensionID != playwrightExtensionID {
		extensionLabel = "Linger Chrome extension"
		installHint = "install the Linger Chrome extension in Chrome and try again"
	}
	if requested != "" {
		if !installed(requested) {
			return userChromeInstall{}, &BrowserCommandError{"BROWSER_EXTENSION_UNAVAILABLE", "install the " + extensionLabel + " in the Chrome profile " + requested, false}
		}
		return userChromeInstall{executable, requested}, nil
	}
	var state struct {
		Profile struct {
			LastUsed string `json:"last_used"`
		} `json:"profile"`
	}
	if encoded, err := os.ReadFile(filepath.Join(data, "Local State")); err == nil {
		_ = json.Unmarshal(encoded, &state)
	}
	candidates := []string{state.Profile.LastUsed, "Default"}
	if entries, err := os.ReadDir(data); err == nil {
		for _, entry := range entries {
			candidates = append(candidates, entry.Name())
		}
	}
	for _, profile := range candidates {
		if chromeProfilePattern.MatchString(profile) && installed(profile) {
			return userChromeInstall{executable, profile}, nil
		}
	}
	return userChromeInstall{}, &BrowserCommandError{"BROWSER_EXTENSION_UNAVAILABLE", installHint, false}
}
