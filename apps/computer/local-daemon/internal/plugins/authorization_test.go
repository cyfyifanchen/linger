package plugins

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestConnectorAuthorization(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	root := t.TempDir()
	put := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0700); err != nil {
			t.Fatal(err)
		}
	}
	const manifest = `{"id":"sample","name":"Sample","connectors":[{"id":"chat","name":"Chat","transport":"stdio","command":"demo"}]}`
	put("sample.json", manifest)
	put("demo", `#!/bin/sh
while IFS= read -r line; do
 case "$line" in
  *'"initialize"'*)
   state=required
   if test -f "$HOME/session";then state=ready;fi
   echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"experimental":{"other":true,"io.linger/authorization":{"state":"'$state'"}},"tools":{}}}}' ;;
  *'"tools/list"'*)
   if test -f "$HOME/session"; then
    echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"lookup"}]}}'
   else
    echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}'
   fi ;;
  *'"io.linger/authorize"'*)
   echo start >> "$HOME/starts"
   while ! test -f "$HOME/session";do /bin/sleep 0.02;done
   echo '{"jsonrpc":"2.0","id":2,"result":{}}' ;;
 esac
done
`)
	m := NewManager(Options{StateDirectory: filepath.Join(root, "state"), PluginsDirectory: root, Environment: func() map[string]string { return map[string]string{"HOME": root, "PATH": root} }})
	defer m.Close()
	ctx := t.Context()
	if _, err := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)}); err != nil {
		t.Fatal(err)
	}
	fp := consent(t, m, "sample")
	enable := ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(true), Fingerprint: fp}
	auth := ConfigureInput{PluginID: "sample", AuthorizeConnector: "chat", Fingerprint: fp}
	if _, err := m.Configure(ctx, enable); err != nil {
		t.Fatal(err)
	}
	check := func(state string) {
		t.Helper()
		c := m.Discover(ctx, nil).Plugins[0].Connectors[0]
		if c.Authorization != state || (state == "ready") != (len(c.ToolNames) > 0) {
			t.Fatalf("expected %s, got %+v", state, c)
		}
	}
	check("required")
	for _, invalid := range []ConfigureInput{{PluginID: "sample", AuthorizeConnector: "chat"}, {PluginID: "sample", AuthorizeConnector: "chat", Fingerprint: fp, Enabled: enable.Enabled}} {
		if _, err := m.Configure(ctx, invalid); err == nil {
			t.Fatal("accepted an invalid request")
		}
	}
	starts := filepath.Join(root, "starts")
	if _, err := os.Stat(starts); !os.IsNotExist(err) {
		t.Fatal("passive probe attempted login")
	}
	for range 2 {
		result, err := m.Configure(ctx, auth)
		if err != nil || result.Connectors[0].Authorization != "pending" {
			t.Fatalf("login: %+v %v", result, err)
		}
	}
	check("pending")
	put("session", "")
	for deadline := time.Now().Add(3 * time.Second); ; {
		m.writeMu.Lock()
		done := len(m.authorizations) == 0
		m.writeMu.Unlock()
		if done {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("authorization did not complete")
		}
		time.Sleep(10 * time.Millisecond)
	}
	check("ready")
	if got, _ := os.ReadFile(starts); string(got) != "start\n" {
		t.Fatal("login was not coalesced")
	}
	if _, err := m.Configure(ctx, auth); err != nil {
		t.Fatal(err)
	}
	enable.Enabled = boolPtrForTest(false)
	if _, err := m.Configure(ctx, enable); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Configure(ctx, auth); err == nil {
		t.Fatal("disabled plugin authorized")
	}
	enable.Enabled = boolPtrForTest(true)
	if _, err := m.Configure(ctx, enable); err != nil {
		t.Fatal(err)
	}
	put("sample.json", manifest+"\n")
	auth.Fingerprint = consent(t, m, "sample")
	if _, err := m.Configure(ctx, auth); err == nil {
		t.Fatal("replacement reused old grant")
	}
}
