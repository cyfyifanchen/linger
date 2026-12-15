package app

import (
	"strings"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestLocalPluginAuthorizationRequest(t *testing.T) {
	id, fp := "chat", strings.Repeat("a", 64)
	req := httpapi.PluginConfigureRequest{AuthorizeConnector: &id}
	if validPluginConfigureRequest(req) {
		t.Fatal("missing fingerprint")
	}
	req.Fingerprint = &fp
	if !validPluginConfigureRequest(req) {
		t.Fatal("rejected authorization")
	}
	req.DisconnectConnector = &id
	if validPluginConfigureRequest(req) {
		t.Fatal("accepted simultaneous login and disconnect")
	}
	req.AuthorizeConnector = nil
	if !validPluginConfigureRequest(req) {
		t.Fatal("rejected disconnect")
	}
	req.Enabled = new(bool)
	if validPluginConfigureRequest(req) {
		t.Fatal("combined auth and mutation")
	}
}
