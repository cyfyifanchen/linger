//go:build !windows

package plugins

import (
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
)

func vaultParent(pid int) (os.FileInfo, error) {
	if runtime.GOOS == "darwin" {
		path, err := exec.Command("/bin/ps", "-ww", "-p", strconv.Itoa(pid), "-o", "comm=").Output()
		if err != nil {
			return nil, err
		}
		return os.Stat(strings.TrimSpace(string(path)))
	}
	return os.Stat("/proc/" + strconv.Itoa(pid) + "/exe")
}
