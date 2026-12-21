package localtools

import (
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/unix"
)

const (
	actuatorDirectory = "com.simplexai.linger"
	actuatorFilename  = "desktop-actuator.lock"
)

// The desktop lane serializes this Daemon's calls. Its sessions share one
// open description until every driver has acknowledged input cleanup.
type desktopActuator struct {
	mu       sync.Mutex
	cacheDir string
	lock     *os.File
	refs     int
}

func (a *desktopActuator) acquire() error {
	if a == nil {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	var err error
	if a.lock == nil {
		a.lock, err = openDesktopActuator(a.cacheDir)
	} else {
		// A cache cleaner may have replaced the name between two inputs.
		err = checkActuatorEntry(a.lock, "file", 0600)
	}
	if err != nil {
		return codedErrorf("COMPUTER_BUSY", "desktop control is unavailable: %w", errNotSent)
	}
	a.refs++
	return nil
}

func (a *desktopActuator) release() {
	if a == nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.refs--
	if a.refs == 0 {
		// Never unlink the shared inode. A contender may already have opened it.
		privatefs.ReleaseLock(a.lock)
		a.lock = nil
	}
}

func openDesktopActuator(cacheDir string) (*os.File, error) {
	if cacheDir == "" {
		// HOME can describe an isolated runtime. Skydive uses the login account.
		account, err := user.Current()
		if err != nil || !filepath.IsAbs(account.HomeDir) {
			return nil, errors.New("desktop account is unavailable")
		}
		cacheDir = filepath.Join(account.HomeDir, "Library", "Caches")
	}
	cacheFD, err := unix.Open(cacheDir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW_ANY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	cache := os.NewFile(uintptr(cacheFD), cacheDir)
	defer cache.Close()
	if err := privatefs.CheckFile(cache, "directory", false); err != nil {
		return nil, err
	}
	if err := unix.Mkdirat(cacheFD, actuatorDirectory, 0700); err != nil && !errors.Is(err, unix.EEXIST) {
		return nil, err
	}
	dirFD, err := unix.Openat(cacheFD, actuatorDirectory, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	dir := os.NewFile(uintptr(dirFD), filepath.Join(cacheDir, actuatorDirectory))
	defer dir.Close()
	if err := checkActuatorEntry(dir, "directory", os.ModeDir|0700); err != nil {
		return nil, err
	}
	fd, err := unix.Openat(dirFD, actuatorFilename, unix.O_RDWR|unix.O_CREAT|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0600)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), filepath.Join(dir.Name(), actuatorFilename))
	if err := privatefs.CheckFile(file, "file", true); err != nil {
		privatefs.ReleaseLock(file)
		return nil, err
	}
	ok, err := privatefs.TryLock(file)
	if !ok || err != nil {
		privatefs.ReleaseLock(file)
		if err == nil {
			err = unix.EWOULDBLOCK
		}
		return nil, err
	}
	if err := checkActuatorEntry(file, "file", 0600); err != nil {
		privatefs.ReleaseLock(file)
		return nil, err
	}
	return file, nil
}

func checkActuatorEntry(file *os.File, kind string, mode os.FileMode) error {
	if err := privatefs.CheckFile(file, kind, true); err != nil {
		return err
	}
	info, err := file.Stat()
	if err != nil {
		return err
	}
	entry, err := os.Lstat(file.Name())
	if err != nil || !os.SameFile(info, entry) || info.Mode() != mode {
		return errors.New("invalid desktop control entry")
	}
	return nil
}
