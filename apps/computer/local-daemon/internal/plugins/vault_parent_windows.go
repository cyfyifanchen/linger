package plugins

import (
	"os"

	"golang.org/x/sys/windows"
)

func vaultParent(pid int) (os.FileInfo, error) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(handle)
	path := make([]uint16, 32768)
	n := uint32(len(path))
	if err := windows.QueryFullProcessImageName(handle, 0, &path[0], &n); err != nil {
		return nil, err
	}
	return os.Stat(windows.UTF16ToString(path[:n]))
}
