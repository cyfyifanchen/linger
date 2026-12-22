package integration_test

import (
	"net/http"
	"testing"
)

const generationLanguagePath = "/v0/account/generation-language"

func setGenerationLanguage(t *testing.T, env *testEnv, client *http.Client, language string, seed bool) {
	t.Helper()
	status, _, body := env.request(client, http.MethodPut, generationLanguagePath,
		map[string]any{"language": language, "only_if_unset": seed}, "")
	if status != http.StatusNoContent {
		t.Fatalf("set generation language: status=%d body=%s", status, body)
	}
}

func TestAccountGenerationLanguage(t *testing.T) {
	allowParallelIntegrationTest(t)
	env := newPersistentSessionEnv(t)
	alice := env.login("alice", alicePassword)
	for _, tc := range []struct {
		client  *http.Client
		payload map[string]any
		want    int
	}{
		{newClient(t), map[string]any{"language": "en"}, http.StatusUnauthorized},
		{alice, map[string]any{"language": "en", "account_id": "other"}, http.StatusBadRequest},
		{alice, map[string]any{"language": "arbitrary instructions"}, http.StatusBadRequest},
		{alice, map[string]any{}, http.StatusBadRequest},
	} {
		if status, _, _ := env.request(tc.client, http.MethodPut, generationLanguagePath, tc.payload, ""); status != tc.want {
			t.Fatalf("status=%d want=%d", status, tc.want)
		}
	}
	assertLanguage := func(want string) {
		t.Helper()
		var got string
		if err := env.pool.QueryRow(t.Context(), `SELECT generation_language FROM accounts WHERE id='account_alice'`).Scan(&got); err != nil || got != want {
			t.Fatalf("language=%q want=%q err=%v", got, want, err)
		}
	}
	setGenerationLanguage(t, env, alice, "zh-CN", true)
	assertLanguage("zh-CN")
	setGenerationLanguage(t, env, alice, "en", false)
	setGenerationLanguage(t, env, alice, "zh-CN", true)
	assertLanguage("en")
}
