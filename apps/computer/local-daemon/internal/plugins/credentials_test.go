package plugins

import (
	"bytes"
	"errors"
	"os"
	"testing"

	"github.com/zalando/go-keyring"
)

// Unit tests must never modify the developer's system keychain.
func TestMain(m *testing.M) {
	keyring.MockInit()
	saveWrappingKey = func(account, value string) error {
		return keyring.Set(pluginVaultName, account, value)
	}
	os.Exit(m.Run())
}

func TestCredentialMigrationAndRestart(t *testing.T) {
	opts := Options{StateDirectory: t.TempDir()}
	m := NewManager(opts)
	legacy := []byte(`{"schema":"linger.local-plugins/v1","plugins":{"dsh":{"enabled":true,"env":{"DEEPSEEK_API_KEY":"old-value"}}}}`)
	if err := os.WriteFile(m.storePath(), legacy, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.readStore(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(m.storePath())
	if err != nil || bytes.Contains(data, []byte("old-value")) {
		t.Fatal("unprotected credential")
	}
	state, err := NewManager(opts).readStore()
	if err != nil || state.Plugins["dsh"].Env["DEEPSEEK_API_KEY"] != "old-value" {
		t.Fatal("lost migrated entry")
	}
	if err := keyring.Delete(pluginVaultName, m.keyAccount()); err != nil {
		t.Fatal(err)
	}
	if _, err := m.readStore(); err == nil {
		t.Fatal("accepted inaccessible settings")
	}
	after, _ := os.ReadFile(m.storePath())
	if !bytes.Equal(after, data) {
		t.Fatal("replaced inaccessible settings")
	}
}

func TestClearLastCredential(t *testing.T) {
	m := NewManager(Options{StateDirectory: t.TempDir()})
	if err := m.writeStore(storedState{Plugins: map[string]storedPluginEntry{"one": {Env: map[string]string{"TOKEN": "private"}}}}); err != nil {
		t.Fatal(err)
	}
	state, err := m.readStore()
	if err != nil {
		t.Fatal(err)
	}
	delete(state.Plugins, "one")
	if err := m.writeStore(state); err != nil {
		t.Fatal(err)
	}
	if _, err := keyring.Get(pluginVaultName, m.keyAccount()); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatal("key retained after last credential cleared")
	}
	if _, err := m.readStore(); err != nil {
		t.Fatal(err)
	}
}
