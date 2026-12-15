// Package browser opens links on the local Computer.
package browser

import (
	"errors"
	"os/exec"
	"path/filepath"
)

// Open launches the system browser without logging the target or passing it to a shell.
func Open(target, goos string, environment map[string]string) error {
	var command *exec.Cmd
	switch goos {
	case "darwin":
		command = exec.Command("open", target)
	case "linux":
		command = exec.Command("xdg-open", target)
	case "windows":
		systemRoot := environment["SYSTEMROOT"]
		if systemRoot == "" {
			systemRoot = `C:\Windows`
		}
		command = exec.Command(filepath.Join(systemRoot, "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", target)
	default:
		return errors.New("Automatic browser setup is unsupported on this platform")
	}
	if err := command.Start(); err != nil {
		return err
	}
	go func() { _ = command.Wait() }()
	return nil
}
