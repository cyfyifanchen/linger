package integration_test

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type workItemActor struct {
	ID   string `json:"id"`
	Kind string `json:"kind"`
}

type workItemAssignment struct {
	Actor      workItemActor `json:"actor"`
	AssignedBy workItemActor `json:"assigned_by"`
}

type workItemAccessGrant struct {
	Actor     workItemActor `json:"actor"`
	GrantedBy workItemActor `json:"granted_by"`
}

type workItemResponse struct {
	ID                   string                `json:"id"`
	TenantID             string                `json:"tenant_id"`
	Number               int64                 `json:"number"`
	Kind                 string                `json:"kind"`
	Title                string                `json:"title"`
	Description          string                `json:"description"`
	Priority             string                `json:"priority"`
	State                string                `json:"state"`
	Resolution           *string               `json:"resolution"`
	Version              int64                 `json:"version"`
	CreatedBy            workItemActor         `json:"created_by"`
	UpdatedBy            workItemActor         `json:"updated_by"`
	Assignees            []workItemAssignment  `json:"assignees"`
	ExplicitAccessGrants []workItemAccessGrant `json:"explicit_access_grants"`
	OriginRoomID         *string               `json:"origin_room_id"`
	WorkRoomID           *string               `json:"work_room_id"`
	ArchivedAt           *time.Time            `json:"archived_at"`
}

func newWorkItemEnv(t *testing.T) (*testEnv, *http.Client) {
	t.Helper()
	env := newWorkItemHTTPEnv(t, config.ForTest())
	return env, env.login("alice", alicePassword)
}

func newWorkItemHTTPEnv(t *testing.T, cfg config.Config) *testEnv {
	t.Helper()
	databaseURL := newIntegrationDatabase(t)
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	cfg.DatabaseURL, cfg.SessionTTL, cfg.CookieName = databaseURL, time.Hour, "teamhub_session"
	cfg.ArtifactStorageRoot = integrationArtifactRoot(t)
	application, err := newIntegrationApp(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	return &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server}
}

func TestHumanWorkItemCore(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemEnv(t)
	seedPeerAgent(t, env, "actor_work_item_peer")
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	createPayload := map[string]any{
		"kind":               "issue",
		"title":              "Ship Work Items " + suffix,
		"description":        "Implement the durable Human workflow.",
		"assignee_actor_ids": []string{"actor_work_item_peer", "actor_acme_official"},
	}
	createKey := "work-item-create-" + suffix
	status, headers, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", createPayload, createKey)
	if status != http.StatusCreated {
		t.Fatalf("create Work Item status=%d body=%s", status, body)
	}
	if headers.Get("Idempotent-Replay") != "" {
		t.Fatalf("first create marked as replay: %q", headers.Get("Idempotent-Replay"))
	}
	var created workItemResponse
	decode(t, body, &created)
	if created.ID == "" || created.TenantID != acmeTenant || created.Number != 1 || created.Kind != "issue" || created.Priority != "medium" || created.State != "open" || created.Version != 1 {
		t.Fatalf("unexpected created Work Item: %+v", created)
	}
	if created.CreatedBy.ID != "actor_acme_alice" || created.UpdatedBy.ID != "actor_acme_alice" || len(created.Assignees) != 2 {
		t.Fatalf("creator or initial Assignments were not server-derived: %+v", created)
	}

	status, replayHeaders, replayBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", createPayload, createKey)
	if status != http.StatusCreated || replayHeaders.Get("Idempotent-Replay") != "true" || !bytes.Equal(replayBody, body) {
		t.Fatalf("create replay status=%d replay=%q body=%s", status, replayHeaders.Get("Idempotent-Replay"), replayBody)
	}
	changedPayload := map[string]any{"kind": "issue", "title": "Changed replay"}
	status, _, _ = env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", changedPayload, createKey)
	if status != http.StatusConflict {
		t.Fatalf("changed create replay status=%d want=409", status)
	}

	status, _, visible := env.request(alice, http.MethodGet, "/v0/work-items/"+created.ID, nil, "")
	if status != http.StatusOK || !bytes.Contains(visible, []byte(created.ID)) {
		t.Fatalf("Human cannot read the Work Item status=%d body=%s", status, visible)
	}
	status, _, listBody := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/work-items?kind=issue&state=open&priority=medium", nil, "")
	if status != http.StatusOK || !bytes.Contains(listBody, []byte(created.ID)) {
		t.Fatalf("same-Tenant Human list status=%d body=%s", status, listBody)
	}

	status, _, updatedBody := env.request(alice, http.MethodPatch, "/v0/work-items/"+created.ID, map[string]any{
		"expected_version": 1,
		"title":            "Ship Tenant Issues",
		"priority":         "urgent",
	}, "work-item-update-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("update Work Item status=%d body=%s", status, updatedBody)
	}
	var updated workItemResponse
	decode(t, updatedBody, &updated)
	if updated.Title != "Ship Tenant Issues" || updated.Priority != "urgent" || updated.Version != 2 {
		t.Fatalf("unexpected metadata update: %+v", updated)
	}
	status, _, _ = env.request(alice, http.MethodPatch, "/v0/work-items/"+created.ID, map[string]any{
		"expected_version": 1, "title": "Stale overwrite",
	}, "work-item-stale-"+suffix)
	if status != http.StatusConflict {
		t.Fatalf("stale metadata update status=%d want=409", status)
	}
	concurrentUpdates := make(chan asyncHTTPResult, 2)
	for index, title := range []string{"Concurrent title A", "Concurrent title B"} {
		if err := startAsyncJSONRequest(concurrentUpdates, title, alice, http.MethodPatch, env.server.URL+"/v0/work-items/"+created.ID, fmt.Sprintf("work-item-update-race-%s-%d", suffix, index), map[string]any{
			"expected_version": updated.Version, "title": title,
		}); err != nil {
			t.Fatal(err)
		}
	}
	statuses := []int{receiveWithin(t, concurrentUpdates, 30*time.Second).status, receiveWithin(t, concurrentUpdates, 30*time.Second).status}
	sort.Ints(statuses)
	if statuses[0] != http.StatusOK || statuses[1] != http.StatusConflict {
		t.Fatalf("concurrent metadata statuses=%v want=[200 409]", statuses)
	}
	status, _, updatedBody = env.request(alice, http.MethodGet, "/v0/work-items/"+created.ID, nil, "")
	if status != http.StatusOK {
		t.Fatalf("get after concurrent update status=%d body=%s", status, updatedBody)
	}
	decode(t, updatedBody, &updated)
	if updated.Version != 3 {
		t.Fatalf("concurrent update version=%d want=3", updated.Version)
	}

	updated = transitionWorkItem(t, env, alice, created.ID, updated.Version, "in_progress", "", "work-item-start-"+suffix)
	updated = transitionWorkItem(t, env, alice, created.ID, updated.Version, "resolved", "completed", "work-item-resolve-"+suffix)
	if updated.Resolution == nil || *updated.Resolution != "completed" {
		t.Fatalf("resolved Work Item lost resolution: %+v", updated)
	}
	updated = transitionWorkItem(t, env, alice, created.ID, updated.Version, "open", "", "work-item-reopen-"+suffix)
	if updated.Resolution != nil {
		t.Fatalf("reopen retained resolution: %+v", updated)
	}
	status, _, _ = env.request(alice, http.MethodPost, "/v0/work-items/"+created.ID+"/transitions", map[string]any{
		"expected_version": updated.Version, "state": "open",
	}, "work-item-invalid-transition-"+suffix)
	if status != http.StatusConflict {
		t.Fatalf("invalid transition status=%d want=409", status)
	}

	status, _, assignmentBody := env.request(alice, http.MethodPut, "/v0/work-items/"+created.ID+"/assignments/actor_acme_alice", nil, "work-item-assign-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("add Assignment status=%d body=%s", status, assignmentBody)
	}
	var assignment workItemAssignment
	decode(t, assignmentBody, &assignment)
	if assignment.Actor.ID != "actor_acme_alice" || assignment.AssignedBy.ID != "actor_acme_alice" {
		t.Fatalf("unexpected Assignment: %+v", assignment)
	}
	status, replayHeaders, replayBody = env.request(alice, http.MethodPut, "/v0/work-items/"+created.ID+"/assignments/actor_acme_alice", nil, "work-item-assign-"+suffix)
	if status != http.StatusOK || replayHeaders.Get("Idempotent-Replay") != "true" || !bytes.Equal(replayBody, assignmentBody) {
		t.Fatalf("Assignment replay status=%d replay=%q body=%s", status, replayHeaders.Get("Idempotent-Replay"), replayBody)
	}

	status, _, grantBody := env.request(alice, http.MethodPut, "/v0/work-items/"+created.ID+"/access-grants/actor_acme_official", nil, "work-item-grant-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("add Agent grant status=%d body=%s", status, grantBody)
	}
	var grant workItemAccessGrant
	decode(t, grantBody, &grant)
	if grant.Actor.ID != "actor_acme_official" || grant.Actor.Kind != "agent" || grant.GrantedBy.ID != "actor_acme_alice" {
		t.Fatalf("unexpected Agent access grant: %+v", grant)
	}
	status, _, _ = env.request(alice, http.MethodPut, "/v0/work-items/"+created.ID+"/access-grants/actor_acme_alice", nil, "work-item-human-grant-"+suffix)
	if status != http.StatusBadRequest {
		t.Fatalf("Human explicit grant status=%d want=400", status)
	}
	status, _, relationBody := env.request(alice, http.MethodGet, "/v0/work-items/"+created.ID, nil, "")
	if status != http.StatusOK {
		t.Fatalf("get Work Item relationships status=%d body=%s", status, relationBody)
	}
	var related workItemResponse
	decode(t, relationBody, &related)
	if len(related.Assignees) != 3 || len(related.ExplicitAccessGrants) != 1 || related.Version != updated.Version {
		t.Fatalf("unexpected relationship projection: %+v", related)
	}
	status, _, deleteBody := env.request(alice, http.MethodDelete, "/v0/work-items/"+created.ID+"/assignments/actor_acme_alice", nil, "work-item-unassign-"+suffix)
	if status != http.StatusNoContent || len(deleteBody) != 0 {
		t.Fatalf("delete Assignment status=%d body=%s", status, deleteBody)
	}
	status, deleteHeaders, deleteBody := env.request(alice, http.MethodDelete, "/v0/work-items/"+created.ID+"/assignments/actor_acme_alice", nil, "work-item-unassign-"+suffix)
	if status != http.StatusNoContent || deleteHeaders.Get("Idempotent-Replay") != "true" || len(deleteBody) != 0 {
		t.Fatalf("delete Assignment replay status=%d replay=%q body=%s", status, deleteHeaders.Get("Idempotent-Replay"), deleteBody)
	}
	status, _, deleteBody = env.request(alice, http.MethodDelete, "/v0/work-items/"+created.ID+"/access-grants/actor_acme_official", nil, "work-item-revoke-"+suffix)
	if status != http.StatusNoContent || len(deleteBody) != 0 {
		t.Fatalf("delete access grant status=%d body=%s", status, deleteBody)
	}

	status, _, archivedBody := env.request(alice, http.MethodPost, "/v0/work-items/"+created.ID+"/archive", map[string]any{
		"expected_version": updated.Version,
	}, "work-item-archive-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("archive Work Item status=%d body=%s", status, archivedBody)
	}
	var archived workItemResponse
	decode(t, archivedBody, &archived)
	if archived.ArchivedAt == nil || archived.State != "open" || archived.Version != updated.Version+1 {
		t.Fatalf("archive changed lifecycle or version incorrectly: %+v", archived)
	}
	status, _, defaultList := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/work-items", nil, "")
	if status != http.StatusOK || bytes.Contains(defaultList, []byte(created.ID)) {
		t.Fatalf("default list includes archived Work Item status=%d body=%s", status, defaultList)
	}
	status, _, archivedList := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/work-items?archived=true", nil, "")
	if status != http.StatusOK || !bytes.Contains(archivedList, []byte(created.ID)) {
		t.Fatalf("archived list omitted Work Item status=%d body=%s", status, archivedList)
	}
	status, _, unarchivedBody := env.request(alice, http.MethodPost, "/v0/work-items/"+created.ID+"/unarchive", map[string]any{
		"expected_version": archived.Version,
	}, "work-item-unarchive-"+suffix)
	if status != http.StatusOK {
		t.Fatalf("unarchive Work Item status=%d body=%s", status, unarchivedBody)
	}

	var activityCount int
	if err := env.pool.QueryRow(context.Background(), "select count(*) from work_item_activities where work_item_id=$1", created.ID).Scan(&activityCount); err != nil {
		t.Fatal(err)
	}
	if activityCount != 12 {
		t.Fatalf("activity_count=%d want=12", activityCount)
	}
}

func TestHumanWorkItemListScope(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemEnv(t)
	bob := seedPeerHuman(t, env)
	carol := seedOtherTenantHuman(t, env)
	const otherTenant = "tenant_conversation_other"
	const workItemsPath = "/v0/tenants/"
	acmeItems := workItemsPath + acmeTenant + "/work-items"
	otherItems := workItemsPath + otherTenant + "/work-items"

	create := func(client *http.Client, path, title string, assignees ...string) string {
		t.Helper()
		body := map[string]any{"kind": "issue", "title": title}
		if len(assignees) > 0 {
			body["assignee_actor_ids"] = assignees
		}
		key := "work-item-scope-" + strings.ReplaceAll(title, " ", "-")
		status, _, response := env.request(client, http.MethodPost, path, body, key)
		if status != http.StatusCreated {
			t.Fatalf("create %q status=%d body=%s", title, status, response)
		}
		var item workItemResponse
		decode(t, response, &item)
		return item.ID
	}
	owned := create(alice, acmeItems, "Alice created")
	assigned := create(bob, acmeItems, "Assigned to Alice", "actor_acme_alice")
	unrelated := create(bob, acmeItems, "Bob created")
	other := create(carol, otherItems, "Carol created")
	seedPeerAgent(t, env, "actor_scope_sponsored")
	roomID := createPrivateRoom(t, env, alice, "Scope decisions", "scope-decisions-room")
	const sponsored = "work_item_scope_sponsored"
	const decisionTask = "work_item_scope_decision"
	for _, fixture := range []struct {
		query string
		args  []any
	}{
		{`INSERT INTO work_items(id,tenant_id,number,kind,title,created_by_actor_id,updated_by_actor_id)
		  VALUES($1,'tenant_acme',4,'issue','Sponsored Agent issue','actor_acme_official','actor_acme_official'),
		        ($2,'tenant_acme',5,'task','Task with a decision','actor_acme_official','actor_acme_official')`,
			[]any{sponsored, decisionTask}},
		{`INSERT INTO work_item_assignments(work_item_id,tenant_id,actor_id,assigned_by_actor_id)
		  VALUES($1,'tenant_acme','actor_scope_sponsored','actor_acme_official')`, []any{sponsored}},
		{`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments)
		  VALUES('message_scope_decision','tenant_acme',$1,'actor_acme_official','Approve?',
		         '[{"type":"text","content":"Approve?"}]')`, []any{roomID}},
		{`INSERT INTO message_cards(message_id,tenant_id,room_id,decision_owner_actor_id,card_type,intent)
		  VALUES('message_scope_decision','tenant_acme',$1,'actor_acme_alice','personal_notice','decision_requested')`, []any{roomID}},
		{`INSERT INTO decisions(id,tenant_id,room_id,message_id,kind,requested_by_actor_id,decider_actor_id,alter_ego_task_id,request,view,expires_at)
		  VALUES('decision_scope','tenant_acme',$1,'message_scope_decision','runtime_permission',
		         'actor_acme_official','actor_acme_alice',$2,
		         jsonb_build_object('context_key','scope-decision','action_digest','sha256:'||repeat('a',64),'runtime','{}'::jsonb),
		         '{"kind":"code","title":"Approve the task","rationale":"The task is waiting"}',now()+interval '10 minutes')`,
			[]any{roomID, decisionTask}},
	} {
		if _, err := env.pool.Exec(t.Context(), fixture.query, fixture.args...); err != nil {
			t.Fatal(err)
		}
	}

	list := func(t *testing.T, client *http.Client, path string) httpapi.WorkItemPage {
		t.Helper()
		status, _, body := env.request(client, http.MethodGet, path, nil, "")
		if status != http.StatusOK {
			t.Fatalf("list %s status=%d body=%s", path, status, body)
		}
		var page httpapi.WorkItemPage
		decode(t, body, &page)
		return page
	}
	assertItems := func(t *testing.T, page httpapi.WorkItemPage, want ...string) {
		t.Helper()
		var got []string
		for _, item := range page.Items {
			got = append(got, item.Id)
		}
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Fatalf("listed IDs=%v want=%v", got, want)
		}
	}
	all := []string{owned, assigned, unrelated, sponsored, decisionTask}
	for _, query := range []string{"", "?scope=tenant", "?scope="} {
		assertItems(t, list(t, alice, acmeItems+query), all...)
	}
	t.Run("sponsored Agent assignment", func(t *testing.T) {
		query := "?scope=personal&assignee_actor_id=actor_scope_sponsored"
		assertItems(t, list(t, alice, acmeItems+query), sponsored)
		assertItems(t, list(t, bob, acmeItems+query))
	})
	t.Run("Task decision", func(t *testing.T) {
		query := "?scope=personal&kind=task"
		assertItems(t, list(t, alice, acmeItems+query), decisionTask)
		assertItems(t, list(t, bob, acmeItems+query))
	})
	assertItems(t, list(t, bob, acmeItems+"?scope=personal"), assigned, unrelated)
	assertItems(t, list(t, carol, otherItems+"?scope=personal"), other)

	t.Run("personal pagination", func(t *testing.T) {
		personalPage := acmeItems + "?scope=personal&limit=2"
		first := list(t, alice, personalPage)
		if len(first.Items) != 2 || !first.Page.HasMore || first.Page.NextCursor == nil {
			t.Fatalf("expected two personal items followed by a cursor, got %+v", first)
		}
		second := list(t, alice, personalPage+"&cursor="+url.QueryEscape(*first.Page.NextCursor))
		if len(second.Items) != 2 || second.Page.HasMore || second.Page.NextCursor != nil {
			t.Fatalf("expected the final two personal items, got %+v", second)
		}
		assertItems(t, httpapi.WorkItemPage{Items: append(first.Items, second.Items...)}, owned, assigned, sponsored, decisionTask)
	})

	t.Run("invalid scopes", func(t *testing.T) {
		for _, scope := range []string{"invalid", "Personal"} {
			status, _, body := env.request(alice, http.MethodGet, acmeItems+"?scope="+scope+"&limit=1", nil, "")
			if status != http.StatusBadRequest {
				t.Errorf("scope %q status=%d want=%d body=%s", scope, status, http.StatusBadRequest, body)
				continue
			}
			var response struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			decode(t, body, &response)
			if response.Error.Code != "INVALID_REQUEST" {
				t.Errorf("scope %q error code=%s want=INVALID_REQUEST", scope, response.Error.Code)
			}
		}
	})

	for _, tc := range []struct {
		client *http.Client
		path   string
		status int
	}{
		{alice, otherItems + "?scope=personal", http.StatusNotFound},
		{carol, acmeItems + "?scope=personal", http.StatusNotFound},
		{alice, acmeItems + "?scope=personal&cursor=invalid", http.StatusBadRequest},
	} {
		if status, _, body := env.request(tc.client, http.MethodGet, tc.path, nil, ""); status != tc.status {
			t.Errorf("list %s status=%d want=%d body=%s", tc.path, status, tc.status, body)
		}
	}
}

func TestConcurrentWorkItemNumbersAreTenantUnique(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newWorkItemEnv(t)
	const total = 12
	results := make(chan asyncHTTPResult, total)
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	for index := range total {
		payload := map[string]any{"kind": "issue", "title": fmt.Sprintf("Concurrent issue %02d", index)}
		if err := startAsyncJSONRequest(results, strconv.Itoa(index), alice, http.MethodPost, env.server.URL+"/v0/tenants/"+acmeTenant+"/work-items", fmt.Sprintf("work-item-concurrent-%s-%02d", suffix, index), payload); err != nil {
			t.Fatal(err)
		}
	}
	numbers := make([]int, 0, total)
	for range total {
		result := receiveWithin(t, results, 30*time.Second)
		if result.err != nil {
			t.Fatal(result.err)
		}
		if result.status != http.StatusCreated {
			t.Fatalf("concurrent create %s status=%d body=%s", result.name, result.status, result.body)
		}
		var created workItemResponse
		decode(t, result.body, &created)
		numbers = append(numbers, int(created.Number))
	}
	sort.Ints(numbers)
	for index, number := range numbers {
		if number != index+1 {
			t.Fatalf("tenant numbers=%v", numbers)
		}
	}
	seen := map[string]struct{}{}
	cursor := ""
	for pageIndex := 0; pageIndex < 3; pageIndex++ {
		path := "/v0/tenants/" + acmeTenant + "/work-items?limit=5"
		if cursor != "" {
			path += "&cursor=" + url.QueryEscape(cursor)
		}
		status, _, body := env.request(alice, http.MethodGet, path, nil, "")
		if status != http.StatusOK {
			t.Fatalf("list Work Item page %d status=%d body=%s", pageIndex, status, body)
		}
		var page struct {
			Items []workItemResponse `json:"items"`
			Page  struct {
				HasMore    bool    `json:"has_more"`
				NextCursor *string `json:"next_cursor"`
			} `json:"page"`
		}
		decode(t, body, &page)
		for _, item := range page.Items {
			if _, exists := seen[item.ID]; exists {
				t.Fatalf("Work Item %s appeared on multiple pages", item.ID)
			}
			seen[item.ID] = struct{}{}
		}
		if pageIndex < 2 {
			if !page.Page.HasMore || page.Page.NextCursor == nil || *page.Page.NextCursor == page.Items[len(page.Items)-1].ID {
				t.Fatalf("page %d returned a missing or transparent cursor: %+v", pageIndex, page.Page)
			}
			cursor = *page.Page.NextCursor
		} else if page.Page.HasMore || page.Page.NextCursor != nil {
			t.Fatalf("last page unexpectedly has another cursor: %+v", page.Page)
		}
	}
	if len(seen) != total {
		t.Fatalf("paginated Work Items=%d want=%d", len(seen), total)
	}
}

func transitionWorkItem(t *testing.T, env *testEnv, client *http.Client, id string, expectedVersion int64, state, resolution, key string) workItemResponse {
	t.Helper()
	payload := map[string]any{"expected_version": expectedVersion, "state": state}
	if resolution != "" {
		payload["resolution"] = resolution
	}
	status, _, body := env.request(client, http.MethodPost, "/v0/work-items/"+id+"/transitions", payload, key)
	if status != http.StatusOK {
		t.Fatalf("transition Work Item to %s status=%d body=%s", state, status, body)
	}
	var item workItemResponse
	decode(t, body, &item)
	if item.State != state || item.Version != expectedVersion+1 {
		t.Fatalf("unexpected transition result: %+v", item)
	}
	return item
}
