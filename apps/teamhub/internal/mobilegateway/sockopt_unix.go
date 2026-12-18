//go:build darwin || linux

package mobilegateway

import (
	"net"

	"golang.org/x/sys/unix"
)

func setTCPNotSentLowat(conn *net.TCPConn, lowat int) error {
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	var setErr error
	if err := raw.Control(func(fd uintptr) {
		setErr = unix.SetsockoptInt(int(fd), unix.IPPROTO_TCP, unix.TCP_NOTSENT_LOWAT, lowat)
	}); err != nil {
		return err
	}
	return setErr
}
