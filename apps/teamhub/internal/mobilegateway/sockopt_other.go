//go:build !darwin && !linux

package mobilegateway

import "net"

func setTCPNotSentLowat(*net.TCPConn, int) error {
	return nil
}
