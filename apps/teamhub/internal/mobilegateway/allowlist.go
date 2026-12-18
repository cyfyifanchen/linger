package mobilegateway

import "strings"

// mobileRoutes is the Mobile API: every TeamHub route a phone may call. A
// pattern segment ":" matches one path segment. Anything else answers 404
// inside the Gateway, so sign-in, password, logout, local identity, Computer
// enrollment, Agent Runtime, internal and Agent API routes are unreachable
// from a phone.
var mobileRoutes = []struct {
	method  string
	pattern string
}{
	{"GET", "/v0/me"},
	{"GET", "/v0/session"},
	{"GET", "/v0/events"},
	{"GET", "/v0/tenants/:/rooms"},
	{"GET", "/v0/tenants/:/room-activity"},
	{"POST", "/v0/tenants/:/rooms"},
	{"GET", "/v0/tenants/:/another-me"},
	{"GET", "/v0/tenants/:/agent-availability"},
	{"GET", "/v0/tenants/:/agents"},
	{"GET", "/v0/tenants/:/agents/:/avatar-image"},
	{"GET", "/v0/rooms/:"},
	{"GET", "/v0/rooms/:/events"},
	{"GET", "/v0/rooms/:/members"},
	{"PUT", "/v0/rooms/:/members/:"},
	{"GET", "/v0/rooms/:/messages"},
	{"GET", "/v0/rooms/:/messages/:"},
	{"POST", "/v0/rooms/:/messages"},
	{"PUT", "/v0/rooms/:/read-state"},
	// Swiping a chat in the drawer pins it or deletes it, as the desktop's
	// row menu does; TeamHub checks who may delete.
	{"PUT", "/v0/rooms/:/pin"},
	{"DELETE", "/v0/rooms/:"},
	{"POST", "/v0/rooms/:/message-attachment-uploads"},
	{"DELETE", "/v0/rooms/:/message-attachment-uploads/:"},
	{"GET", "/v0/rooms/:/browser-takeover"},
	{"POST", "/v0/rooms/:/browser-takeover/:"},
	{"GET", "/v0/rooms/:/live-viewport"},
	{"GET", "/v0/rooms/:/live-viewport/:/frame"},
	{"POST", "/v0/rooms/:/live-viewport/:/control"},
	{"GET", "/v0/rooms/:/run-statuses"},
	{"GET", "/v0/rooms/:/runtime-presentation-runs"},
	{"GET", "/v0/rooms/:/runs/:/runtime-presentation-events"},
	{"POST", "/v0/rooms/:/runs/:/cancel"},
	{"GET", "/v0/rooms/:/runs/:/activities"},
	{"POST", "/v0/decisions/:"},
	{"GET", "/v0/decisions/:/screenshot"},
	{"GET", "/v0/tenants/:/voice-media-policy"},
	{"POST", "/v0/rooms/:/voice-sessions"},
	{"GET", "/v0/voice-sessions/:"},
	{"POST", "/v0/voice-sessions/:/connection-credentials"},
	{"POST", "/v0/voice-sessions/:/dictation-commit"},
	{"POST", "/v0/voice-sessions/:/captures"},
	{"POST", "/v0/voice-captures/:/stop"},
	{"GET", "/v0/voice-captures/:"},
	{"GET", "/v0/voice-sessions/:/events"},
	{"GET", "/v0/voice-sessions/:/events/stream"},
	{"GET", "/v0/voice-sessions/:/transcript-events"},
	{"DELETE", "/v0/voice-sessions/:"},
	{"GET", "/v0/tenants/:/memory"},
	{"GET", "/v0/tenants/:/memory/:"},
	{"GET", "/v0/documents/:"},
	{"GET", "/v0/documents/:/downloads"},
	{"GET", "/v0/document-versions/:"},
	{"GET", "/v0/document-versions/:/content"},
	{"GET", "/v0/document-assets/:/content"},
	{"GET", "/v0/tenants/:/personal-wiki/documents"},
	{"GET", "/v0/library/documents"},
	{"PUT", "/v0/me/phone/push-grant"},
	{"DELETE", "/v0/me/phone/push-grant"},
	{"PUT", "/v0/me/phone/push-preferences"},
	// The phone says it is looking at a Room, which holds back its pushes.
	{"POST", "/v0/rooms/:/presence"},
	{"GET", "/v0/mobile/relays"},
	{"GET", "/v0/rooms/:/routines"},
	{"GET", "/v0/external-apps"},
	{"GET", "/v0/external-connections"},
	{"GET", "/v0/external-connections/:/agent-grants"},
	{"PUT", "/v0/external-connections/:/agent-grants/:"},
	{"GET", "/v0/tenants/:/local-computers"},
	{"POST", "/v0/tenants/:/agents"},
	{"PATCH", "/v0/tenants/:/agents/:"},
	{"DELETE", "/v0/tenants/:/agents/:"},
	{"PUT", "/v0/tenants/:/agents/:/avatar"},
	{"POST", "/v0/tenants/:/direct-rooms"},
	{"PATCH", "/v0/routines/:"},
	// Decision cards answered on the phone: a connection_auth or AnotherMe
	// apps card starts or resumes a Connection and checks its OAuth; a
	// provider_key or search_key card saves the key it asks for.
	{"GET", "/v0/external-connections/:"},
	{"POST", "/v0/external-connections"},
	{"POST", "/v0/external-connections/:/reauthorizations"},
	{"POST", "/v0/external-connections/:/status-checks"},
	{"POST", "/v0/external-connections/:/disconnects"},
	{"PUT", "/v0/external-apps/provider-key"},
	{"GET", "/v0/web-search/backends"},
	{"PUT", "/v0/web-search/backends/:/key"},
	{"PUT", "/v0/web-search/local-search"},
	{"GET", "/v0/web-search/site-authorizations"},
	{"DELETE", "/v0/web-search/site-authorizations/:"},
	{"POST", "/v0/mobile/relays"},
	{"DELETE", "/v0/mobile/relays/:"},
	// Tasks and Work Items: in-chat background tasks, task execution and
	// conversation, and the personal Tasks list, detail and comments.
	{"GET", "/v0/rooms/:/background-tasks"},
	{"POST", "/v0/rooms/:/background-tasks/:/cancel"},
	{"GET", "/v0/tasks/:/execution"},
	{"GET", "/v0/tasks/:/conversation"},
	{"GET", "/v0/tasks/:/runtime-presentation-runs"},
	{"GET", "/v0/tenants/:/work-items"},
	{"GET", "/v0/work-items/:"},
	{"GET", "/v0/work-items/:/comments"},
	{"POST", "/v0/work-items/:/comments"},
	// Mail Canvas confirmation & single-user native Markdown editing.
	{"GET", "/v0/documents/:/mail"},
	{"POST", "/v0/documents/:/mail"},
	{"POST", "/v0/documents/:/mail/decline"},
	{"PUT", "/v0/documents/:/markdown"},
	{"POST", "/v0/documents/:/versions"},
	{"PATCH", "/v0/documents/:"},
	{"PATCH", "/v0/documents/:/draft-title"},
	// Routines full lifecycle (create, delete, run now) and Feishu setup check.
	{"POST", "/v0/rooms/:/routines"},
	{"DELETE", "/v0/routines/:"},
	{"POST", "/v0/routines/:/run"},
	{"GET", "/v0/external-apps/feishu-mail/setup"},
	{"PUT", "/v0/external-connections/:/auto-reminders"},
	// Library document search.
	{"GET", "/v0/library/documents/search"},
	// Chat enhancements: reactions, threads, forward, redelivery.
	{"PUT", "/v0/rooms/:/messages/:/reactions/:"},
	{"DELETE", "/v0/rooms/:/messages/:/reactions/:"},
	{"POST", "/v0/rooms/:/messages/:/thread"},
	{"POST", "/v0/rooms/:/messages/:/forward"},
	{"POST", "/v0/rooms/:/runs/:/redeliver-unconfirmed-inputs"},
	// Room management: rename, member removal, participation, room documents, collaboration protocol.
	{"PATCH", "/v0/rooms/:"},
	{"DELETE", "/v0/rooms/:/members/:"},
	{"PUT", "/v0/rooms/:/participation"},
	{"GET", "/v0/rooms/:/documents"},
	{"GET", "/v0/rooms/:/team-md"},
	{"GET", "/v0/tenants/:/actors"},
	// Meetings follow-up and Personal Profile reading/editing.
	{"DELETE", "/v0/tenants/:/me/meetings/:"},
	{"GET", "/v0/voice-captures/:/questions"},
	{"POST", "/v0/voice-captures/:/questions"},
	{"POST", "/v0/voice-captures/:/questions/:/task"},
	{"POST", "/v0/voice-captures/:/transcript-recovery/retry"},
	{"GET", "/v0/tenants/:/personal-profile"},
	{"POST", "/v0/tenants/:/personal-profile/revisions"},
	// External IM channels: listing, WeChat QR pairing lifecycle, toggle/disconnect,
	// and opening the paired Another Me channel room.
	{"GET", "/v0/channels"},
	{"PATCH", "/v0/channels/:"},
	{"DELETE", "/v0/channels/:"},
	{"POST", "/v0/channels/:/pairings"},
	{"GET", "/v0/channels/pairings/:"},
	{"POST", "/v0/channels/pairings/:/verify-code"},
	{"POST", "/v0/tenants/:/another-me/channels/:"},
}

func allowed(method, path string) bool {
	segments := strings.Split(strings.Trim(path, "/"), "/")
	for _, route := range mobileRoutes {
		if route.method != method {
			continue
		}
		pattern := strings.Split(strings.Trim(route.pattern, "/"), "/")
		if len(pattern) != len(segments) {
			continue
		}
		matched := true
		for i, part := range pattern {
			if part == ":" {
				if segments[i] == "" {
					matched = false
					break
				}
				continue
			}
			if part != segments[i] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

// Route is one Mobile API operation: an HTTP method and a path pattern whose
// ":" segments match any single segment.
type Route struct {
	Method  string
	Pattern string
}

// Routes lists the Mobile API, so TeamHub can check that every entry is a
// real public operation.
func Routes() []Route {
	out := make([]Route, 0, len(mobileRoutes))
	for _, route := range mobileRoutes {
		out = append(out, Route{Method: route.method, Pattern: route.pattern})
	}
	return out
}
