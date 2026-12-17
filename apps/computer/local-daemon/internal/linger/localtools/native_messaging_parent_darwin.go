//go:build darwin

package localtools

import (
	"bytes"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

func nativeMessagingParentExecutable() string {
	pid := os.Getppid()
	var fallback string
	for range 5 {
		if pid <= 1 {
			break
		}
		execPath := darwinProcessExecutable(pid)
		if validated := validatedBrowserExecutable(execPath); validated != "" {
			if !strings.Contains(validated, ".app/Contents/Frameworks/") {
				return validated
			}
			if fallback == "" {
				fallback = validated
			}
		}
		parent := darwinParentPID(pid)
		if parent <= 1 || parent == pid {
			break
		}
		pid = parent
	}
	return fallback
}

func darwinProcessExecutable(pid int) string {
	if pid <= 0 {
		return ""
	}
	raw, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil {
		return ""
	}
	return parseDarwinProcArgs2ExecPath(raw)
}

func parseDarwinProcArgs2ExecPath(raw []byte) string {
	if len(raw) <= 4 {
		return ""
	}
	rest := raw[4:]
	end := bytes.IndexByte(rest, 0)
	if end <= 0 {
		return ""
	}
	return strings.TrimSpace(string(rest[:end]))
}

func darwinParentPID(pid int) int {
	if pid <= 0 {
		return 0
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil {
		return 0
	}
	return int(kp.Eproc.Ppid)
}
