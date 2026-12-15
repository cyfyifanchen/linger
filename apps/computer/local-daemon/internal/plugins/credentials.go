package plugins

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"runtime"
	"time"

	"github.com/zalando/go-keyring"
)

const pluginVaultName = "Linger Local Plugins"
const sealedSchema = "linger.local-plugins/sealed-v1"

type sealedStore struct {
	Schema     string `json:"schema"`
	Ciphertext []byte `json:"ciphertext"`
}

func (m *Manager) keyAccount() string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(filepath.Clean(m.storePath()))))
}

// Without a default keychain macOS opens a blocking system dialog on add.
var saveWrappingKey = func(account, value string) error {
	if runtime.GOOS == "darwin" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := exec.CommandContext(ctx, "/usr/bin/security", "default-keychain").Run(); err != nil {
			return err
		}
	}
	return keyring.Set(pluginVaultName, account, value)
}

// The OS vault holds one wrapping key per Computer. Updating grants and
// credentials together still requires only one atomic file replacement.
func (m *Manager) storeCipher(create bool) (cipher.AEAD, error) {
	account := m.keyAccount()
	encoded, err := keyring.Get(pluginVaultName, account)
	if create && errors.Is(err, keyring.ErrNotFound) {
		key := make([]byte, 32)
		if _, err = rand.Read(key); err != nil {
			return nil, err
		}
		encoded = base64.StdEncoding.EncodeToString(key)
		if err = saveWrappingKey(account, encoded); err != nil {
			return nil, err
		}
		// Verify the write before replacing a legacy store.
		saved, readErr := keyring.Get(pluginVaultName, account)
		if readErr != nil || saved != encoded {
			return nil, errors.New("could not verify plugin key")
		}
	}
	if err != nil {
		return nil, err
	}
	key, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCMWithRandomNonce(block)
}

func (s storedState) hasCredentials() bool {
	for _, entry := range s.Plugins {
		if len(entry.Env) > 0 || len(entry.OAuth) > 0 {
			return true
		}
	}
	return false
}

func (m *Manager) decodeStore(data []byte) (storedState, error) {
	var wrapper sealedStore
	if err := json.Unmarshal(data, &wrapper); err != nil {
		return storedState{}, err
	}
	sealed := wrapper.Schema == sealedSchema
	if sealed {
		aead, err := m.storeCipher(false)
		if err != nil {
			return storedState{}, err
		}
		data, err = aead.Open(nil, nil, wrapper.Ciphertext, []byte(sealedSchema))
		if err != nil {
			return storedState{}, err
		}
	}
	var state storedState
	if len(data) > maxStoreBytes || json.Unmarshal(data, &state) != nil || state.Schema != storeSchema || state.Plugins == nil {
		return storedState{}, errors.New("invalid plugin store")
	}
	if !sealed && state.hasCredentials() {
		if err := m.writeStore(state); err != nil {
			return storedState{}, err
		}
	}
	state.sealed = sealed || state.hasCredentials()
	return state, nil
}

// Only forget the key after the credential-free state has replaced the ciphertext.
func (m *Manager) forgetWrappingKey() {
	_ = keyring.Delete(pluginVaultName, m.keyAccount())
}
