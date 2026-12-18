package app

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestConnectedAppsResponsesKeepWireShape(t *testing.T) {
	for _, test := range []struct {
		name, want string
		response   any
	}{
		{"empty connections", `{"connections":[]}`, agentListConnectedAppsResponse(nil)},
		{"empty tools", `{"tools":[]}`, agentSearchAppToolsResponse(nil)},
		{"tool schemas",
			`{"tools":[{"tool_slug":"NOTION_READ","tool_version":"20260911_00","name":"Read","description":"Read a page","app_key":"notion","input_schema":{"type":"object","required":["page_id"]},"output_schema":{},"available_connections":[{"connection_id":"connection_1","app_key":"notion","display_name":"Notion","identity_label":"Alice"}]}]}`,
			agentSearchAppToolsResponse([]agentconnectedapps.AppTool{{ToolSlug: "NOTION_READ", ToolVersion: "20260911_00", Name: "Read", Description: "Read a page", AppKey: "notion", InputSchema: map[string]any{"type": "object", "required": []string{"page_id"}}, AvailableConnections: []agentconnectedapps.ConnectedApp{{ConnectionID: "connection_1", AppKey: "notion", DisplayName: "Notion", Identity: "Alice"}}}})},
	} {
		t.Run(test.name, func(t *testing.T) {
			encoded, err := json.Marshal(test.response)
			if err != nil {
				t.Fatal(err)
			}
			var got, want map[string]any
			if err := json.Unmarshal(encoded, &got); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(test.want), &want); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("response=%s want=%s", encoded, test.want)
			}
		})
	}
}

// The CLI shows the Agent issues, never messages, so a domain error's issues
// reach the response.
func TestConnectedAppsErrorsCarryTheirIssues(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	issue := agentconnectedapps.Issue{Path: "tool_version", Code: "tool_version_unavailable", Message: "The pinned version is gone"}
	(&App{}).writeAgentConnectedAppsError(c, "bind connector tools", &agentconnectedapps.Error{Code: "tool_not_found", Message: issue.Message, Issues: []agentconnectedapps.Issue{issue}})
	var envelope struct {
		Error struct {
			Code   string
			Issues []map[string]string
		}
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	want := []map[string]string{{"path": issue.Path, "code": issue.Code, "message": issue.Message}}
	if recorder.Code != http.StatusNotFound || envelope.Error.Code != "tool_not_found" || !reflect.DeepEqual(envelope.Error.Issues, want) {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body)
	}
}

func TestConnectorOperationHashAndDecisionErrors(t *testing.T) {
	inputA := agentconnectedapps.ExecuteInput{
		ConnectionID: " conn_1 ", ToolSlug: " LINEAR_CREATE_ISSUE ", ToolVersion: " 20261015_00 ",
		Arguments: map[string]any{"b": 2, "a": 1},
	}
	inputB := agentconnectedapps.ExecuteInput{
		ConnectionID: "conn_1", ToolSlug: "LINEAR_CREATE_ISSUE", ToolVersion: "20261015_00",
		Arguments: map[string]any{"a": 1, "b": 2},
	}
	if !bytes.Equal(connectorOperationHash("room_1", inputA), connectorOperationHash("room_1", inputB)) {
		t.Fatal("expected connectorOperationHash to normalize whitespace and map key order")
	}
	if bytes.Equal(connectorOperationHash("room_1", inputA), connectorOperationHash("room_2", inputB)) {
		t.Fatal("expected connectorOperationHash to vary by roomID")
	}

	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		err        error
		wantStatus int
		wantCode   string
	}{
		{typedcard.ErrIdempotencyConflict, http.StatusConflict, "idempotency_conflict"},
		{typedcard.ErrRunStopped, http.StatusConflict, "conflict"},
		{typedcard.ErrForbidden, http.StatusForbidden, "forbidden"},
	} {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		if !(&App{}).writeDecisionRequestError(c, tc.err) {
			t.Fatalf("%v: expected handled=true", tc.err)
		}
		var env struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("%v: decode: %v", tc.err, err)
		}
		if rec.Code != tc.wantStatus || env.Error.Code != tc.wantCode {
			t.Fatalf("%v: got (%d,%q) want (%d,%q)", tc.err, rec.Code, env.Error.Code, tc.wantStatus, tc.wantCode)
		}
	}
}

// Older macOS XProtect definitions match Mach-O binaries against MACOS.PIRRIT.TWEN
// when 3 of 5 signature strings are present. Because teamhub and migrate already
// contain two unrelated matches (from transcript_version_id and agent_id), all
// compiled Go sources, local module replacements (contracts/generated/go,
// skills), and embedded assets shipped into teamhub/migrate must avoid the third
// token in both paths and file contents.
func TestTeamHubSourcesAvoidLegacyXProtectToken(t *testing.T) {
	moduleRoot := filepath.Join("..", "..")
	if _, err := os.Stat(filepath.Join(moduleRoot, "go.mod")); err != nil {
		t.Fatalf("locate apps/teamhub module root: %v", err)
	}
	repoRoot := filepath.Join(moduleRoot, "..", "..")
	forbidden := "agent_" + "connected"
	forbiddenBytes := []byte(forbidden)

	type scanRoot struct {
		dir       string
		label     string
		skipDir   func(relSlash, name string) bool
		checkFile func(relSlash string) bool
	}

	roots := []scanRoot{
		{
			dir:   moduleRoot,
			label: "apps/teamhub",
			skipDir: func(relSlash, name string) bool {
				return relSlash != "." && (strings.HasPrefix(name, ".") || relSlash == "tests" || relSlash == "vendor" || name == "testdata")
			},
			checkFile: func(relSlash string) bool {
				if strings.HasSuffix(relSlash, "_test.go") {
					return false
				}
				if strings.HasPrefix(relSlash, "internal/") {
					return true
				}
				return strings.HasSuffix(relSlash, ".go") || strings.HasSuffix(relSlash, ".sql")
			},
		},
		{
			dir:   filepath.Join(repoRoot, "contracts", "generated", "go"),
			label: "contracts/generated/go",
			skipDir: func(relSlash, name string) bool {
				return relSlash != "." && (strings.HasPrefix(name, ".") || name == "testdata")
			},
			checkFile: func(relSlash string) bool {
				return strings.HasSuffix(relSlash, ".go") && !strings.HasSuffix(relSlash, "_test.go")
			},
		},
		{
			dir:   filepath.Join(repoRoot, "skills"),
			label: "skills",
			skipDir: func(relSlash, name string) bool {
				// skills/embed.go embeds all:builtin (including dotfiles under builtin/).
				if relSlash == "builtin" || strings.HasPrefix(relSlash, "builtin/") {
					return false
				}
				return relSlash != "." && (strings.HasPrefix(name, ".") || name == "testdata")
			},
			checkFile: func(relSlash string) bool {
				if strings.HasPrefix(relSlash, "builtin/") {
					return true
				}
				return strings.HasSuffix(relSlash, ".go") && !strings.HasSuffix(relSlash, "_test.go")
			},
		},
	}

	scannedFiles := 0
	for _, root := range roots {
		if _, err := os.Stat(root.dir); err != nil {
			t.Fatalf("locate %s root: %v", root.label, err)
		}
		err := filepath.WalkDir(root.dir, func(current string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			rel, err := filepath.Rel(root.dir, current)
			if err != nil {
				return err
			}
			relSlash := filepath.ToSlash(rel)
			if entry.IsDir() {
				if root.skipDir(relSlash, entry.Name()) {
					return filepath.SkipDir
				}
				return nil
			}
			if !root.checkFile(relSlash) {
				return nil
			}
			scannedFiles++
			displayPath := root.label + "/" + relSlash
			if strings.Contains(strings.ToLower(displayPath), forbidden) {
				t.Errorf("source path %q contains forbidden XProtect false-positive token", displayPath)
			}
			content, err := os.ReadFile(current)
			if err != nil {
				return err
			}
			if bytes.Contains(bytes.ToLower(content), forbiddenBytes) {
				t.Errorf("source file %q contains forbidden XProtect false-positive token", displayPath)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s sources: %v", root.label, err)
		}
	}
	if scannedFiles == 0 {
		t.Fatal("expected at least one source or embedded asset file to be scanned")
	}
}
