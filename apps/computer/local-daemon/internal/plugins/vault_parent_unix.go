//go:build !darwin && !windows

package plugins

import (
	"os"
	"strconv"
)

func vaultParent(pid int) (os.FileInfo, error) {
	return os.Stat("/proc/" + strconv.Itoa(pid) + "/exe")
}
