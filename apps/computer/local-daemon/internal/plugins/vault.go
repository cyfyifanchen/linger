package plugins

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/zalando/go-keyring"
)

const pluginVaultName = "Linger Local Plugins"
const vaultTimeout = 4 * time.Second

func (m *Manager) keyAccount() string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(filepath.Clean(m.storePath()))))
}

// The writer owns the unwrapped key for the daemon lifetime. A failed lookup
// must never turn into key creation for an existing encrypted file.
func (m *Manager) storeCipher(create, fileKey bool) (cipher.AEAD, error) {
	if m.wrappingKey != nil && (create || fileKey == m.fileKey) {
		return m.wrappingKey, nil
	}
	if m.vaultUnavailable {
		return nil, lockedCredentialsError()
	}
	path := filepath.Join(m.stateDir, "local-plugins.key")
	if create && runtime.GOOS == "linux" {
		// Provisioning the private key file opts a headless host in explicitly.
		_, err := os.Lstat(path)
		fileKey = !errors.Is(err, os.ErrNotExist)
	}
	var key []byte
	var err error
	if fileKey {
		key, err = readFileKey(path)
	} else {
		action := "open"
		if create {
			action = "create"
		}
		key, err = accessVault(action, m.keyAccount())
	}
	if err != nil || len(key) != 32 {
		m.vaultUnavailable = true
		return nil, lockedCredentialsError()
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	m.fileKey = fileKey
	m.wrappingKey, err = cipher.NewGCMWithRandomNonce(block)
	return m.wrappingKey, err
}

func readFileKey(path string) ([]byte, error) {
	raw, err := privatefs.ReadFile(path, 128)
	if err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
}

// The owner manages a provisioned file key. Never delete it or fall back to it
// when the OS vault cannot be opened.
func (m *Manager) forgetWrappingKey(fileKey bool) {
	m.wrappingKey = nil
	m.fileKey = false
	m.vaultUnavailable = false
	if !fileKey {
		_, _ = accessVault("delete", m.keyAccount())
	}
}

// OS keyring calls cannot be cancelled in-process. The existing process owner
// also terminates the helper's children (including macOS security) on timeout.
var accessVault = func(action, account string) ([]byte, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), vaultTimeout)
	defer cancel()
	return runVaultProcess(ctx, exec.Command(exe, "plugin-vault"), action, account)
}

func runVaultProcess(ctx context.Context, cmd *exec.Cmd, action, account string) ([]byte, error) {
	var out bytes.Buffer
	cmd.Stdin = strings.NewReader(action + " " + account)
	cmd.Stdout = &out
	if err := process.Run(ctx, cmd, 250*time.Millisecond); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// RunVaultHelper serves one private pipe request for this Computer's wrapping
// key. No plugin credentials, keys or vault errors travel in argv or logs.
func RunVaultHelper(in, out *os.File) error {
	// A user-facing invocation must not be a key export or deletion command.
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	self, err := os.Stat(exe)
	if err != nil {
		return err
	}
	parent, err := vaultParent(os.Getppid())
	if err != nil || !os.SameFile(self, parent) {
		return errors.New("invalid vault parent")
	}
	for _, f := range []*os.File{in, out} {
		if info, err := f.Stat(); err != nil || info.Mode()&os.ModeNamedPipe == 0 {
			return errors.New("vault helper requires pipes")
		}
	}
	raw, err := io.ReadAll(io.LimitReader(in, 80))
	action, account, ok := strings.Cut(string(raw), " ")
	if err != nil || !ok || len(account) != 64 {
		return errors.New("invalid vault request")
	}
	if _, err := hex.DecodeString(account); err != nil {
		return err
	}
	key, err := systemVault(action, account)
	if err != nil {
		return err
	}
	_, err = out.Write(key)
	return err
}

// Without a default keychain macOS can prompt to create one.
var prepareVault = func() error {
	if runtime.GOOS == "darwin" {
		return exec.Command("/usr/bin/security", "default-keychain").Run()
	}
	return nil
}

func systemVault(action, account string) ([]byte, error) {
	switch action {
	case "delete":
		return nil, keyring.Delete(pluginVaultName, account)
	case "open", "create":
	default:
		return nil, errors.New("invalid vault operation")
	}
	encoded, err := keyring.Get(pluginVaultName, account)
	if action == "create" && errors.Is(err, keyring.ErrNotFound) {
		if err := prepareVault(); err != nil {
			return nil, err
		}
		key := make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			return nil, err
		}
		encoded = base64.StdEncoding.EncodeToString(key)
		if err := keyring.Set(pluginVaultName, account, encoded); err != nil {
			return nil, err
		}
		if saved, err := keyring.Get(pluginVaultName, account); err != nil || saved != encoded {
			return nil, errors.New("could not verify plugin key")
		}
		return key, nil
	}
	if err != nil {
		return nil, err
	}
	return base64.StdEncoding.DecodeString(encoded)
}
