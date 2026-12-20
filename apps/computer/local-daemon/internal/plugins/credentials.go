package plugins

import (
	"crypto/cipher"
	"encoding/json"
	"errors"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const legacySealedSchema = "linger.local-plugins/sealed-v1"
const sealedSchema = "linger.local-plugins/sealed-v2"

// One atomic file keeps consent and credentials in sync. Only this projection
// can be written when credentials exist. It has no fields for plaintext secrets.
type sealedStore struct {
	Schema          string                 `json:"schema"`
	AllowUnverified bool                   `json:"allow_unverified,omitempty"`
	KeyFile         bool                   `json:"key_file,omitempty"`
	Plugins         map[string]sealedEntry `json:"plugins"`
	Ciphertext      []byte                 `json:"ciphertext,omitempty"` // sealed-v1 only
}

type sealedEntry struct {
	PublicIssues map[string]accessIssue `json:"public_issues,omitempty"`
	Fingerprint  string                 `json:"fingerprint,omitempty"`
	Enabled      *bool                  `json:"enabled,omitempty"`
	Credentials  []byte                 `json:"credentials,omitempty"`
}

type pluginSecrets struct {
	AccessIssues map[string]accessIssue `json:"access_issues,omitempty"`
	Env          map[string]string      `json:"env,omitempty"`
	OAuth        map[string]oauthGrant  `json:"oauth,omitempty"`
}

func lockedCredentialsError() *PluginError {
	return &PluginError{Code: CodeProbeFailed, Message: "Cannot access plugin credentials. Unlock the credential store or restore its key and retry.", Retryable: true}
}

func credentialBinding(id, fingerprint string) []byte {
	return []byte(sealedSchema + "\x00" + id + "\x00" + fingerprint)
}

func (m *Manager) decodeStore(data []byte) (storedState, error) {
	var disk sealedStore
	if err := json.Unmarshal(data, &disk); err != nil {
		return storedState{}, err
	}
	if disk.Schema != sealedSchema {
		return m.readLegacyStore(disk, data)
	}
	if disk.Plugins == nil || len(disk.Ciphertext) > 0 {
		return storedState{}, errors.New("invalid sealed plugin store")
	}
	state := storedState{
		Schema: storeSchema, AllowUnverified: disk.AllowUnverified,
		Plugins: make(map[string]storedPluginEntry, len(disk.Plugins)),
		sealed:  true, keyFile: disk.KeyFile,
	}
	key, _ := m.storeCipher(false, disk.KeyFile)
	for id, record := range disk.Plugins {
		entry := storedPluginEntry{Fingerprint: record.Fingerprint, Enabled: record.Enabled, AccessIssues: record.PublicIssues}
		if record.Credentials != nil {
			// Preserve the original bytes even if this key or record is unavailable.
			entry.locked = record.Credentials
			if key != nil {
				plain, err := key.Open(nil, nil, record.Credentials, credentialBinding(id, record.Fingerprint))
				var secrets pluginSecrets
				if err == nil && json.Unmarshal(plain, &secrets) == nil {
					entry.Env, entry.OAuth, entry.AccessIssues, entry.locked = secrets.Env, secrets.OAuth, secrets.AccessIssues, nil
				}
			}
		}
		state.Plugins[id] = entry
	}
	return state, nil
}

func (m *Manager) readLegacyStore(disk sealedStore, data []byte) (storedState, error) {
	sealed := disk.Schema == legacySealedSchema
	if sealed {
		key, err := m.storeCipher(false, false)
		if err != nil {
			return storedState{}, err
		}
		data, err = key.Open(nil, nil, disk.Ciphertext, []byte(legacySealedSchema))
		if err != nil {
			return storedState{}, err
		}
	} else if disk.Schema != storeSchema {
		return storedState{}, errors.New("unsupported plugin store")
	}
	var state storedState
	if len(data) > maxStoreBytes || json.Unmarshal(data, &state) != nil || state.Schema != storeSchema || state.Plugins == nil {
		return storedState{}, errors.New("invalid plugin store")
	}
	state.sealed = sealed
	if sealed || state.hasCredentials() {
		if err := m.writeStore(state); err != nil {
			return storedState{}, err
		}
		state.sealed, state.keyFile = state.hasCredentials(), m.fileKey
	}
	return state, nil
}

// Anonymous discovery can require a login before a vault exists. Keep
// account challenges and any non-public metadata inside the sealed envelope.
func (entry storedPluginEntry) needsKey() bool {
	if len(entry.Env)+len(entry.OAuth) > 0 {
		return true
	}
	for _, issue := range entry.AccessIssues {
		if issue.State == "expired" || (issue.Metadata != "" && (!publicEndpoint(issue.Metadata) || strings.Contains(issue.Metadata, "?"))) {
			return true
		}
	}
	return false
}

func (s storedState) hasCredentials() bool {
	for _, entry := range s.Plugins {
		if entry.locked != nil || entry.needsKey() {
			return true
		}
	}
	return false
}

func (m *Manager) sealEntries(state storedState) ([]byte, error) {
	disk := sealedStore{Schema: sealedSchema, AllowUnverified: state.AllowUnverified, KeyFile: state.keyFile, Plugins: make(map[string]sealedEntry, len(state.Plugins))}
	var key cipher.AEAD
	for id, entry := range state.Plugins {
		record := sealedEntry{Fingerprint: entry.Fingerprint, Enabled: entry.Enabled, Credentials: entry.locked}
		if entry.needsKey() {
			if entry.locked != nil {
				return nil, lockedCredentialsError()
			}
			plain, err := json.Marshal(pluginSecrets{Env: entry.Env, OAuth: entry.OAuth, AccessIssues: entry.AccessIssues})
			if err != nil {
				return nil, err
			}
			if key == nil {
				key, err = m.storeCipher(!state.sealed, state.keyFile)
				if err != nil {
					return nil, lockedCredentialsError()
				}
				disk.KeyFile = m.fileKey
			}
			record.Credentials = key.Seal(nil, nil, plain, credentialBinding(id, entry.Fingerprint))
		} else {
			record.PublicIssues = entry.AccessIssues
		}
		disk.Plugins[id] = record
	}
	return json.Marshal(disk)
}

func (m *Manager) writeStore(state storedState) error {
	path := m.storePath()
	if path == "" {
		return &PluginError{Code: CodeProbeFailed, Message: "Computer state directory is not configured."}
	}
	state.Schema = storeSchema
	if state.Plugins == nil {
		state.Plugins = map[string]storedPluginEntry{}
	}
	encoded, err := json.Marshal(state)
	if err != nil {
		return err
	}
	size := len(encoded)
	for _, entry := range state.Plugins {
		size += len(entry.locked)
	}
	if size > maxStoreBytes {
		return &PluginError{Code: CodeInvalidConfig, Message: "Local plugin settings exceed the size limit."}
	}
	protect := state.hasCredentials()
	if protect {
		encoded, err = m.sealEntries(state)
		if err != nil {
			return err
		}
		if len(encoded) >= 2*maxStoreBytes {
			return errors.New("sealed plugin settings exceed the size limit")
		}
	}
	if err := privatefs.WriteFile(path, append(encoded, '\n'), false); err != nil {
		return err
	}
	clear(m.pendingAccess)
	if state.sealed && !protect {
		m.forgetWrappingKey(state.keyFile)
	}
	return nil
}
