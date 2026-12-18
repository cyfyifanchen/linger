package mobilegateway

import "testing"

func TestAllowedVoiceMediaPolicyReadOnly(t *testing.T) {
	if !allowed("GET", "/v0/tenants/tenant_1/voice-media-policy") {
		t.Fatal("GET /v0/tenants/:tenantId/voice-media-policy should be allowed on mobile")
	}
	if allowed("PUT", "/v0/tenants/tenant_1/voice-media-policy") {
		t.Fatal("PUT /v0/tenants/:tenantId/voice-media-policy must not be allowed on mobile")
	}
	if allowed("PUT", "/v0/tenants/tenant_1/voice-settings") {
		t.Fatal("PUT /v0/tenants/:tenantId/voice-settings must not be allowed on mobile")
	}
}

func TestAllowedRoomAndAgentManagement(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{"POST", "/v0/tenants/tenant_1/rooms", true},
		{"PUT", "/v0/rooms/room_1/members/actor_1", true},
		{"PATCH", "/v0/tenants/tenant_1/agents/agent_1", true},
		{"PUT", "/v0/tenants/tenant_1/agents/agent_1/avatar", true},
		{"DELETE", "/v0/rooms/room_1/members/actor_1", true},
		{"PATCH", "/v0/rooms/room_1", true},
		{"PUT", "/v0/rooms/room_1/pin", true},
		{"DELETE", "/v0/rooms/room_1", true},
		{"DELETE", "/v0/tenants/tenant_1/agents/agent_1", true},
		{"DELETE", "/v0/routines/routine_1", true},
		{"POST", "/v0/routines/routine_1/run", true},
		{"POST", "/v0/rooms/room_1/routines", true},
		{"GET", "/v0/documents/doc_1/mail", true},
		{"POST", "/v0/documents/doc_1/mail", true},
		{"POST", "/v0/documents/doc_1/mail/decline", true},
		{"PUT", "/v0/documents/doc_1/markdown", true},
		{"POST", "/v0/documents/doc_1/versions", true},
		{"GET", "/v0/external-apps/feishu-mail/setup", true},
		{"PUT", "/v0/external-connections/conn_1/auto-reminders", true},
		{"GET", "/v0/library/documents/search", true},
		{"GET", "/v0/tenants/tenant_1/personal-profile", true},
		{"POST", "/v0/tenants/tenant_1/personal-profile/revisions", true},
		{"GET", "/v0/tenants/tenant_1/messages/search", false},
		{"GET", "/v0/rooms/room_1/history-shares", false},
		{"GET", "/v0/tenants/tenant_1/personal-insights", false},
		{"POST", "/v0/tenants/tenant_1/personal-profile-generations", false},
		{"GET", "/v0/tenants/tenant_1/agents/agent_1/skill-bindings", false},
		{"POST", "/v0/documents/doc_1/collaboration-credentials", false},
		{"POST", "/v0/auth/login", false},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestAllowedExternalConnectionDisconnects(t *testing.T) {
	if !allowed("POST", "/v0/external-connections/conn_1/disconnects") {
		t.Fatal("POST /v0/external-connections/:id/disconnects should be allowed on mobile")
	}
	if allowed("DELETE", "/v0/external-connections/conn_1") {
		t.Fatal("DELETE /v0/external-connections/:id must not be allowed on mobile")
	}
}

func TestAllowedIMChannels(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{"GET", "/v0/channels", true},
		{"PATCH", "/v0/channels/wechat", true},
		{"DELETE", "/v0/channels/wechat", true},
		{"POST", "/v0/channels/wechat/pairings", true},
		{"GET", "/v0/channels/pairings/pair_1", true},
		{"POST", "/v0/channels/pairings/pair_1/verify-code", true},
		{"POST", "/v0/tenants/tenant_1/another-me/channels/wechat", true},
		{"POST", "/v0/channels", false},
		{"DELETE", "/v0/channels/pairings/pair_1", false},
		{"GET", "/v0/tenants/tenant_1/another-me/channels/wechat", false},
		{"GET", "/internal/v1/channels/bindings", false},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestAllowedLiveViewport(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{"GET", "/v0/rooms/room_1/live-viewport", true},
		{"GET", "/v0/rooms/room_1/live-viewport/vp_1/frame", true},
		{"POST", "/v0/rooms/room_1/live-viewport/vp_1/control", true},
		{"POST", "/v0/rooms/room_1/live-viewport", false},
		{"POST", "/v0/rooms/room_1/live-viewport/vp_1/frame", false},
		{"GET", "/v0/rooms/room_1/live-viewport/vp_1/control", false},
		{"DELETE", "/v0/rooms/room_1/live-viewport/vp_1", false},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}
