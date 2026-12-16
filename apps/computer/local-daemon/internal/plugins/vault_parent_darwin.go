package plugins

import (
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

// Use the kernel's executable vnode, never the process's argument strings.
// This is the proc_pidpath call for the CGO-free daemon.
func vaultParent(pid int) (os.FileInfo, error) {
	const (
		procInfoCallPIDInfo = 2
		procPIDPathInfo     = 11
	)
	var path [4 * unix.PathMax]byte
	_, _, errno := unix.Syscall6(unix.SYS_PROC_INFO, procInfoCallPIDInfo, uintptr(pid), procPIDPathInfo, 0,
		uintptr(unsafe.Pointer(&path[0])), uintptr(len(path))) //nolint:gosec // G103: proc_pidpath writes into this fixed buffer with the supplied byte limit.
	if errno != 0 {
		return nil, errno
	}
	return os.Stat(unix.ByteSliceToString(path[:]))
}
