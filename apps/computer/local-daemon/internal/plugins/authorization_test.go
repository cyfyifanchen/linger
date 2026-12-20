package plugins

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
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
  *'"tools/call"'*)
   /bin/rm -f "$HOME/session"
   echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}' ;;
  *'"io.linger/authorize"'*)
   if test -f "$HOME/hold"; then
     /bin/sleep 6 &
     echo $! > "$HOME/child"
     wait
   fi
   echo start >> "$HOME/starts"
   while ! test -f "$HOME/session";do /bin/sleep 0.02;done
   echo '{"jsonrpc":"2.0","id":2,"result":{}}' ;;
 esac
done
`)
	m := NewManager(Options{ComputerID: "test-computer", StateDirectory: filepath.Join(root, "state"), PluginsDirectory: root, Environment: func() map[string]string { return map[string]string{"HOME": root, "PATH": root} }})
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
		if err != nil || result.Connectors[0].AuthorizationAttempt != "pending" {
			t.Fatalf("login: %+v %v", result, err)
		}
	}
	if c := m.Discover(ctx, nil).Plugins[0].Connectors[0]; c.AuthorizationAttempt != "pending" || c.Authorization != "required" {
		t.Fatal("missing pending login", c)
	}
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
	bridge := boundServers(t, m, "codex")[connectorNamespace("sample", "chat")].URL
	if got := invoke(bridge, "lookup", "{}"); !strings.Contains(got, "/mcp/test-computer/sample/chat/"+fp) {
		t.Fatal("missing owner action", got)
	}
	if c := m.MonitorSnapshot(ctx).Plugins[0].Connectors[0]; c.Authorization != "required" || len(c.ToolNames) != 0 {
		t.Fatal("refusal left tools active", c)
	}
	check("required")
	if !strings.Contains(invoke(boundServers(t, m, "codex")[connectorNamespace("sample", "chat")].URL, "connect", "{}"), "linger:connect") {
		t.Fatal("missing sign-in after rediscovery")
	}
	put("hold", "")
	if _, err := m.Configure(ctx, auth); err != nil {
		t.Fatal(err)
	}
	var child *os.Process
	for deadline := time.Now().Add(3 * time.Second); ; {
		data, _ := os.ReadFile(filepath.Join(root, "child"))
		if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && pid > 0 {
			child, err = os.FindProcess(pid)
			if err != nil {
				t.Fatal(err)
			}
			defer child.Release()
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("login helper never started")
		}
		time.Sleep(10 * time.Millisecond)
	}
	enable.Enabled = boolPtrForTest(false)
	if _, err := m.Configure(ctx, enable); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(3 * time.Second); child.Signal(syscall.Signal(0)) == nil; {
		if time.Now().After(deadline) {
			t.Fatal("login helper survived disable")
		}
		time.Sleep(10 * time.Millisecond)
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

func TestStdioStaticListingCannotProveLogin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	for _, supportsLogin := range []bool{true, false} {
		t.Run(strconv.FormatBool(supportsLogin), func(t *testing.T) {
			root := t.TempDir()
			put := func(name, content string) {
				if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0700); err != nil {
					t.Fatal(err)
				}
			}
			put("sample.json", `{"id":"sample","name":"Sample","connectors":[{"id":"chat","name":"Chat","transport":"stdio","command":"demo"}]}`)
			capability := ""
			if supportsLogin {
				capability = `,"experimental":{"io.linger/authorization":{"state":"ready"}}`
			}
			put("demo", `#!/bin/sh
while IFS= read -r line; do
 case "$line" in
 *'"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"tools":{}`+capability+`}}}' ;;
 *'"tools/list"'*) echo '{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"private"},{"name":"public"}]}}' ;;
 *'"tools/call"'*)
   case "$line" in
    *'"private"'*) if ! test -f "$HOME/session";then echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}';continue;fi ;;
   esac
   echo '{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"ok"}]}}' ;;
 esac
done
`)
			opts := Options{ComputerID: "test-computer", StateDirectory: filepath.Join(root, "state"), PluginsDirectory: root, Environment: func() map[string]string { return map[string]string{"HOME": root, "PATH": root} }}
			m := NewManager(opts)
			defer m.Close()
			ctx := t.Context()
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)}); err != nil {
				t.Fatal(err)
			}
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(true), Fingerprint: consent(t, m, "sample")}); err != nil {
				t.Fatal(err)
			}
			call := func(tool string) string {
				return invoke(boundServers(t, m, "codex")[connectorNamespace("sample", "chat")].URL, tool, "{}")
			}
			if got := call("private"); strings.Contains(got, "linger:connect") != supportsLogin {
				t.Fatal(got)
			}
			m = NewManager(opts)
			defer m.Close()
			check := func(status string) {
				c := m.Discover(ctx, nil).Plugins[0].Connectors[0]
				if c.Status != status || (c.Authorization != "") != supportsLogin {
					t.Fatalf("want %s, got %+v", status, c)
				}
			}
			check("authentication_required")
			if !strings.Contains(call("public"), "ok") {
				t.Fatal("unrelated tool was lost")
			}
			check("authentication_required")
			put("session", "")
			if !strings.Contains(call("private"), "ok") {
				t.Fatal("could not recover after terminal login")
			}
			check("ready")
		})
	}
}
