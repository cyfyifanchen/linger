package provider

import (
	"slices"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestImageOmissionActivityOncePerOperation(t *testing.T) {
	projection := eventProjection{operationID: "operation"}
	event := native.Event{Kind: native.EventImageOmitted, Status: "text_only"}
	events := projection.project(event)
	if len(events) != 2 || len(projection.project(event)) != 0 {
		t.Fatalf("image notice should open and finish once: %+v", events)
	}
	start, finish := events[0].(map[string]any), events[1].(map[string]any)
	if start["kind"] != "image" || start["activity_id"] != finish["activity_id"] ||
		start["content"].([]map[string]any)[0]["content"] != `{"code":"image_input_omitted","reason":"text_only"}` {
		t.Fatalf("unexpected image notice: %+v", events)
	}
}

// Scripts Agents ran in Rooms, named the same for every Runtime's shell tool.
func TestShellScriptsAreNamedByTheirSteps(t *testing.T) {
	for _, test := range []struct {
		command, kind string
		steps         []string
	}{
		{"teamhub room protocol --json 2>&1 | head -60", "tool", []string{"Reading the room protocol"}},
		{"teamhub knowledge search 'GTA6 datamine leak' --json 2>&1 | head -c 3000", "search", []string{"Searching knowledge"}},
		{"teamhub message read --json 2>/dev/null | head -c 3000", "message_read", []string{"Reading messages"}},
		{"sleep 60; teamhub message read 2>&1 | head -60", "message_read", []string{"Waiting for replies"}},
		{"for i in 1 2 3 4; do sleep 45; teamhub message read --json 2>/dev/null | grep -E 'agent'; done", "message_read", []string{"Waiting for replies"}},
		{"teamhub message emoji message_26abce0f ok_hand", "message", nil},
		{"teamhub message card --title 'Report' --content 'Ready.'", "message", nil},
		{"teamhub message ask-user --title 'Choice' --questions '[{\"question\":\"Pick\",\"options\":[\"A\",\"B\"]}]'", "message", nil},
		{"@'\n[{\"question\":\"Pick\",\"options\":[\"A\",\"B\"]}]\n'@ | teamhub message ask-user --title 'Choice' --questions-file -", "message", nil},
		{"cat notes.md; teamhub message ask-user --title 'Choice' --questions-file q.json", "read", []string{"Reading notes.md"}},
		{"teamhub message send --file - <<'EOF'\nOn it; back soon | ok\nEOF", "message", nil},
		{"cd app && teamhub message send --content hi", "message", nil},
		{"teamhub message send --content $(cat reply.md)", "message", nil},
		{`teamhub agent create --name "GTA6 Story Extractor" --description "Official facts; no leaks." --prompt "You research"`, "tool", []string{"Creating GTA6 Story Extractor"}},
		{"teamhub agent create --help", "tool", []string{"Checking TeamHub commands"}},
		{"teamhub docs get doc_123 --json", "read", []string{"Reading a document"}},
		{"teamhub web search 'rust 2026 edition' --limit 5", "search", []string{"Searching the web"}},
		{"teamhub web open https://example.com/a --output a.md", "browse", []string{"Fetching example.com"}},
		{`teamhub web open "https://www.modelscope.cn/posts/439687" 2>&1 | head -200`, "browse", []string{"Fetching modelscope.cn"}},
		{`teamhub web open --backend firecrawl "$url"`, "browse", []string{"Fetching web pages"}},
		{"teamhub web open --help", "tool", []string{"Checking TeamHub commands"}},
		{"teamhub docs update doc_123 --file notes.md", "file_change", []string{"Editing a document"}},
		{"teamhub task create --title 'Check fares'", "delegation", []string{"Assigning a task"}},
		{"teamhub gmail send --to a@example.com", "tool", []string{"Posting in Gmail"}},
		{"teamhub gmail list --unread", "tool", []string{"Checking Gmail"}},
		{"teamhub github read octo/api#42", "tool", []string{"Checking GitHub"}},
		{"teamhub github create-issue --repo octo/api --title Bug", "tool", []string{"Updating GitHub"}},
		{`teamhub image-gen --provider fal --model fal-ai/flux/dev --prompt "a strawberry" --output ./s.png`, "tool", []string{"Generating an image"}},
		{"teamhub video-gen --provider higgsfield --model seedance_2_5 --job job_1 --job=job_2 --json", "tool", []string{"Checking on the video"}},
		{"teamhub image-gen --provider higgsfield --price", "tool", []string{"Checking image models"}},
		{`cd /tmp; UA="Mozilla/5.0 (X11; Linux x86_64)"; curl -s -A "$UA" "https://www.reddit.com/search.json?q=x" -o /tmp/r1.json; echo "exit=$?"; head -c 500 /tmp/r1.json`, "read", []string{"Fetching reddit.com", "Reading r1.json"}},
		{`curl -sL -H "Referer: https://www.bilibili.com/" "https://en.wikipedia.org/w/api.php?x" | python3 -c "import sys"`, "browse", []string{"Fetching en.wikipedia.org"}},
		{"curl -s https://a.com/x; curl -s https://b.org/y", "browse", []string{"Fetching 2 pages"}},
		{`for u in "https://a.com" "https://b.com"; do curl -s "$u"; done`, "browse", []string{"Fetching web pages"}},
		{"timeout 30 curl -s https://example.com", "browse", []string{"Fetching example.com"}},
		{"fetch_page https://example.com/page", "browse", []string{"Fetching example.com"}},
		{"python3 - <<'EOF'\nimport json\nprint(1)\nEOF", "command", []string{"Running a script"}},
		{"mkdir -p playground/room && cd playground/room && cat > team.md <<'EOF'\n---\nx: y\nEOF", "file_change", []string{"Writing team.md"}},
		{"which lark-cli; lark-cli auth status --json 2>&1 | head -n 40", "command", []string{"Using Lark"}},
		{"rg -n 'Tokyo flights' src", "search", []string{`Searching for "Tokyo flights"`}},
		{"rg flights src | head", "search", []string{`Searching for "flights"`}},
		{`cd /tmp; grep -oE '<a[^>]+href="[^"]+"' bing1.html | head -20`, "search", []string{"Searching"}},
		{"cat notes.md", "read", []string{"Reading notes.md"}},
		{"bash -lc 'head -n 20 plan.md'", "read", []string{"Reading plan.md"}},
		{"cat a.md b.md", "read", []string{"Reading 2 files"}},
		{"ls -la && cat team.md", "read", []string{"Looking through files", "Reading team.md"}},
		{"echo 'teamhub message send' && ls", "search", []string{"Looking through files"}},
		{"git status && git diff", "command", []string{"Checking changes"}},
		{"pnpm --filter @linger/web test src/a.test.ts", "command", []string{"Running tests"}},
		{"go test ./... && go vet ./...", "command", []string{"Running tests", "Checking code"}},
		{"./scripts/build.sh --prod", "command", []string{"Running a script"}},
		{"sed -i '' 's/a/b/' notes.md", "file_change", []string{"Editing notes.md"}},
		{"date -u; TZ=Asia/Shanghai date", "command", []string{"Checking the time"}},
		{"python3 compare_fares.py\nrm out.txt", "file_change", []string{"Running a script", "Organizing files"}},
		{"cat a.md; rg x; curl https://c.com; python3 s.py; git status", "command", []string{"Fetching c.com", "Running a script", "Checking changes"}},
		{"some-unknown-tool --flag", "command", nil},
		{"@'\nDon't split; a | b\n'@ | teamhub message send --file -", "message", nil},
		{"@'\r\nDon't split; a | b\r\n'@ | teamhub.cmd message send --file -", "message", nil},
		{"@\"\r\nDouble quoted body; a | b\r\n\"@ | TEAMHUB.EXE docs create --title 'Plan' --file -", "file_change", []string{"Creating a document"}},
		{"teamhub.cmd message read --json", "message_read", []string{"Reading messages"}},
		{"teamhub.exe docs get doc_123 --json", "read", []string{"Reading a document"}},
		{`C:\Users\alice\AppData\Local\Linger\cli\teamhub.cmd message read --json`, "message_read", []string{"Reading messages"}},
		{`& 'C:\Users\alice\AppData\Local\Linger\cli\teamhub.cmd' docs get doc_123`, "read", []string{"Reading a document"}},
		{`& "C:\Users\alice\AppData\Local\Linger\cli\teamhub.exe" task create --name 'Check'`, "delegation", []string{"Assigning a task"}},
	} {
		kind, _, status := activityPresentation(native.Event{Kind: native.EventToolCall, ToolName: "exec_command", ActivityKind: native.ActivityCommand, Input: map[string]any{"command": test.command}})
		if kind != test.kind || !slices.Equal(status.steps, test.steps) || status.title != "" {
			t.Errorf("%q: got %q %q, want %q %q", test.command, kind, status.steps, test.kind, test.steps)
		}
		if len(status.actions) != len(test.steps) || slices.ContainsFunc(status.actions, func(action statusAction) bool { return action.ID == "" }) {
			t.Errorf("%q: missing structured actions: %+v", test.command, status.actions)
		}
	}
}

func TestPowerShellToolActivityAndTaskCreation(t *testing.T) {
	for _, command := range []string{
		"@'\r\nCan't wait; check a | b\r\n'@ | teamhub.cmd message send --file -",
		"@'\nHello\n'@ | `\nteamhub message send --file -",
		"@'\r\nHello\r\n'@ | `\r\nteamhub.cmd message send --file -",
		"teamhub `\n message send --content \"Done\"",
		"cd .\\my` folder; teamhub message send --content \"Done\"",
		"Write-Output \"He said `\"hi`\"\" | teamhub message send --file -",
		`cd "C:\work\" ; teamhub message send --content "hi"`,
		"$msg=@'\nDon't split\n'@\n$msg | teamhub message send --file -",
		"teamhub message send --content 'It''s fine'",
		"teamhub message card --title 'Report' --content 'Ready.'",
		"@'\r\n[{\"question\":\"Pick\",\"options\":[\"A\",\"B\"]}]\r\n'@ | teamhub.exe message ask-user --title 'Choice' --questions-file -",
	} {
		kind, _, status := activityPresentation(native.Event{
			Kind:         native.EventToolCall,
			ToolName:     "powershell",
			ActivityKind: native.ActivityCommand,
			Input:        map[string]any{"command": command},
		})
		if kind != native.ActivityMessage || status.steps != nil {
			t.Errorf("powershell %q = %q %q, want %q nil", command, kind, status.steps, native.ActivityMessage)
		}
	}

	sleepAskKind, _, sleepAskStatus := activityPresentation(native.Event{
		Kind:         native.EventToolCall,
		ToolName:     "exec_command",
		ActivityKind: native.ActivityCommand,
		Input:        map[string]any{"command": "sleep 5; teamhub message ask-user --title 'Choice' --questions-file q.json"},
	})
	if sleepAskKind != native.ActivityMessage || sleepAskStatus.steps != nil {
		t.Fatalf("sleep + ask-user = %q %q, want %q nil", sleepAskKind, sleepAskStatus.steps, native.ActivityMessage)
	}

	taskCmd := "@'\r\nInvestigate it's failing; check logs | tail\r\n'@ | teamhub.cmd task create --name 'Debug' --requirement-file -"
	kind, _, status := activityPresentation(native.Event{
		Kind:         native.EventToolCall,
		ToolName:     "powershell",
		ActivityKind: native.ActivityCommand,
		Input:        map[string]any{"command": taskCmd},
	})
	if kind != native.ActivityDelegation || !slices.Equal(status.steps, []string{"Assigning a task"}) {
		t.Fatalf("powershell task create = %q %q", kind, status.steps)
	}
	if !createsTaskFor(taskCmd, true) {
		t.Fatalf("createsTaskFor(%q, true) = false, want true", taskCmd)
	}
	if !createsTaskFor("teamhub.cmd `\r\n task create --name 'It''s ready'", true) {
		t.Fatal("createsTaskFor failed for PowerShell line continuation and doubled quotes")
	}
	if !createsTaskFor(`C:\Users\alice\cli\teamhub.exe task create --name 'Debug'`, false) {
		t.Fatal("createsTaskFor failed for full Windows path")
	}
}

func TestShellWrappersAreUnwrapped(t *testing.T) {
	_, input, status := activityPresentation(native.Event{ActivityKind: native.ActivityCommand, Input: map[string]any{"command": "/bin/zsh -lc 'python3 compare_fares.py'"}})
	if input["command"] != "python3 compare_fares.py" || !slices.Equal(status.steps, []string{"Running a script"}) {
		t.Fatalf("got %v %v", input, status)
	}
	_, input, _ = activityPresentation(native.Event{ActivityKind: native.ActivitySearch, Input: map[string]any{"command": "/bin/bash -lc 'ls -la'", "path": "src"}})
	if input["command"] != "ls -la" {
		t.Fatalf("a classified Codex command kept its shell wrapper: %v", input)
	}
	kind, input, status := activityPresentation(native.Event{
		ToolName:     "exec_command",
		ActivityKind: native.ActivityCommand,
		Input:        map[string]any{"command": []any{"/bin/zsh", "-lc", "cat notes.md && git status"}},
	})
	if kind != native.ActivityCommand || input["command"] != "cat notes.md && git status" || !slices.Equal(status.steps, []string{"Reading notes.md", "Checking changes"}) {
		t.Fatalf("array shell wrapper = %q %v %+v", kind, input, status)
	}
	kind, input, status = activityPresentation(native.Event{
		ToolName:     "exec_command",
		ActivityKind: native.ActivityCommand,
		Input:        map[string]any{"command": []string{"teamhub", "task", "create", "--name", "Rivals"}},
	})
	if kind != native.ActivityDelegation || input["command"] != "teamhub task create --name Rivals" || !slices.Equal(status.steps, []string{"Assigning a task"}) {
		t.Fatalf("array task create = %q %v %+v", kind, input, status)
	}
}

func TestToolCallsAreNamedByWhatTheyWorkOn(t *testing.T) {
	for _, test := range []struct {
		name, tool, kind string
		input            map[string]any
		steps            []string
	}{
		{"Claude Read", "Read", native.ActivityRead, map[string]any{"file_path": "/work/notes.md"}, []string{"Reading notes.md"}},
		{"Claude Write", "Write", native.ActivityFileChange, map[string]any{"file_path": "/work/out.md"}, []string{"Writing out.md"}},
		{"Claude Edit", "Edit", native.ActivityFileChange, map[string]any{"file_path": "/work/app.go"}, []string{"Editing app.go"}},
		{"Claude Grep", "Grep", native.ActivitySearch, map[string]any{"pattern": "TODO", "path": "src"}, []string{`Searching for "TODO"`}},
		{"Claude Glob", "Glob", native.ActivitySearch, map[string]any{"pattern": "**/*.ts", "path": "/work/src"}, []string{"Looking through src"}},
		{"Claude WebFetch", "WebFetch", native.ActivityBrowse, map[string]any{"url": "https://www.example.com/a?b=c", "prompt": "summary"}, []string{"Fetching example.com"}},
		{"Claude WebSearch", "WebSearch", native.ActivitySearch, map[string]any{"query": "Phantom   Blade Zero launch reviews and player reactions"}, []string{`Searching for "Phantom Blade Zero launch rev…"`}},
		{"Claude Skill", "Skill", native.ActivityTool, map[string]any{"skill": "pdf"}, []string{"Using a skill"}},
		{"Codex read", "exec_command", native.ActivityRead, map[string]any{"command": "cat a.md", "path": "a.md"}, []string{"Reading a.md"}},
		{"Codex listing", "exec_command", native.ActivitySearch, map[string]any{"command": "ls src", "path": "src"}, []string{"Looking through src"}},
		{"Codex patch", "patch_apply", native.ActivityFileChange, map[string]any{"changes": []any{map[string]any{"path": "a.go"}, map[string]any{"path": "b/b.go"}}}, []string{"Editing 2 files"}},
		{"Codex web search", "web_search", native.ActivitySearch, map[string]any{"query": "fares"}, []string{`Searching for "fares"`}},
		{"Codex open page", "web_search", native.ActivityBrowse, map[string]any{"url": "https://news.example.org/x"}, []string{"Fetching news.example.org"}},
		{"Codex web search before its query", "web_search", native.ActivitySearch, map[string]any{}, []string{"Searching the web"}},
		{"Claude WebSearch without query", "WebSearch", native.ActivitySearch, map[string]any{}, []string{"Searching the web"}},
		{"Pi read", "read", native.ActivityRead, map[string]any{"path": "README.md"}, []string{"Reading README.md"}},
		{"Pi ls", "ls", native.ActivitySearch, map[string]any{"path": "."}, []string{"Looking through files"}},
		{"Antigravity view_file", "view_file", native.ActivityRead, map[string]any{"file_path": "/work/guide.md"}, []string{"Reading guide.md"}},
		{"Antigravity write_to_file", "write_to_file", native.ActivityFileChange, map[string]any{"file_path": "/work/out.ts"}, []string{"Writing out.ts"}},
		{"Antigravity list_dir", "list_dir", native.ActivitySearch, map[string]any{"path": "/work/src"}, []string{"Looking through src"}},
		{"Antigravity find_by_name", "find_by_name", native.ActivitySearch, map[string]any{"pattern": "*.go", "path": "/work/internal"}, []string{"Looking through internal"}},
		{"Antigravity search_web without query", "search_web", native.ActivitySearch, map[string]any{}, []string{"Searching the web"}},
		{"browser MCP", "mcp__browser__navigate", native.ActivityBrowse, map[string]any{"url": "https://example.com"}, nil},
		{"Codex MCP", "lookup", native.ActivityTool, map[string]any{"server": "docs", "arguments": map[string]any{"q": "x"}}, nil},
	} {
		kind, _, status := activityPresentation(native.Event{ToolName: test.tool, ActivityKind: test.kind, Input: test.input})
		if kind != test.kind || !slices.Equal(status.steps, test.steps) {
			t.Errorf("%s: got %q %q, want %q", test.name, kind, status.steps, test.steps)
		}
	}
}

func TestRuntimeDescriptionsHeadTheirCalls(t *testing.T) {
	kind, _, status := activityPresentation(native.Event{ToolName: "Bash", ActivityKind: native.ActivityCommand, ActivityTitle: "Fetch Reddit search results", Input: map[string]any{"command": "curl -s https://www.reddit.com/search.json; python3 parse.py"}})
	if kind != native.ActivityCommand || status.title != "Fetch Reddit search results" || status.steps != nil {
		t.Fatalf("a described command was split into steps: %q %+v", kind, status)
	}
	kind, _, status = activityPresentation(native.Event{ToolName: "Bash", ActivityKind: native.ActivityCommand, ActivityTitle: "Tell the room", Input: map[string]any{"command": "teamhub message send --content hi"}})
	if kind != native.ActivityMessage || status.title != "Tell the room" {
		t.Fatalf("a described message lost its kind: %q %+v", kind, status)
	}
}

func TestActivityStatusActions(t *testing.T) {
	for _, test := range []struct {
		command string
		actions []statusAction
	}{
		{"cat a.md; rg needle; curl https://www.example.com/path; pytest; git status; git diff", []statusAction{
			{ID: "fetch_web", Target: "example.com"}, {ID: "run_tests"}, {ID: "git_check_changes"},
		}},
		{"cat a.md b.md; ls a b; rg needle; rg matches", []statusAction{
			{ID: "read_files", Count: 2}, {ID: "list_files", Count: 2}, {ID: "search_text", Count: 2},
		}},
		{"cat > out.md; sed -i 's/a/b/' notes.md; rg 'some words'", []statusAction{
			{ID: "write_files", Target: "out.md"}, {ID: "edit_files", Target: "notes.md"}, {ID: "search_text", Target: "some words"},
		}},
		{"teamhub docs list; teamhub docs get doc_1; teamhub agent update --name Juno", []statusAction{
			{ID: "teamhub_list_docs"}, {ID: "teamhub_read_doc"}, {ID: "teamhub_update_agent", Target: "Juno"},
		}},
		{"teamhub slack list; teamhub gmail draft; teamhub image-gen", []statusAction{
			{ID: "connector_check", Target: "Slack"}, {ID: "connector_draft", Target: "Gmail"}, {ID: "media_generate", Target: "image"},
		}},
		{"pnpm build; teamhub video-gen --job job_1; teamhub image-gen --price", []statusAction{
			{ID: "build_project"}, {ID: "media_check_job", Target: "video"}, {ID: "media_check_models", Target: "image"},
		}},
		{"sleep 30; teamhub message read", []statusAction{{ID: "wait_replies"}}},
	} {
		_, _, status := activityPresentation(native.Event{ActivityKind: native.ActivityCommand, Input: map[string]any{"command": test.command}})
		if !slices.Equal(status.actions, test.actions) {
			t.Errorf("%q: got actions %+v, want %+v", test.command, status.actions, test.actions)
		}
	}
	_, _, webSearch := activityPresentation(native.Event{
		ActivityKind: native.ActivitySearch,
		ToolName:     "WebSearch",
		Input:        map[string]any{"query": "train fares"},
	})
	if !slices.Equal(webSearch.actions, []statusAction{{ID: "search_web", Target: "train fares"}}) {
		t.Errorf("web search actions = %+v", webSearch.actions)
	}
}

func TestThinkingWithoutTitlesIsTitledFromItsText(t *testing.T) {
	// Pi streams its thinking; the title is the first line.
	projection := eventProjection{operationID: "operation"}
	first := projection.project(native.Event{Kind: native.EventReasoning, Body: "Checking"})
	if len(first) != 1 || first[0].(map[string]any)["title"] != nil {
		t.Fatalf("thinking did not start untitled: %v", first)
	}
	titled := projection.project(native.Event{Kind: native.EventReasoning, Body: " the files\nThen I will"})
	if len(titled) != 1 || titled[0].(map[string]any)["title"] != "Checking the files" {
		t.Fatalf("the first line was not the title: %v", titled)
	}
	if again := projection.project(native.Event{Kind: native.EventReasoning, Body: " compare them\nand more"}); len(again) != 0 {
		t.Fatalf("the rest of the thinking was titled again: %v", again)
	}
	events := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-1", ToolName: "read", ActivityKind: native.ActivityRead})
	if len(events) != 3 || events[0].(map[string]any)["status"] != "working" {
		t.Fatalf("working was not restored before the tool: %v", events)
	}

	// A Claude thinking block of one line is titled when the tool follows it.
	projection = eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventReasoning, Body: "Plan the reply before answering"})
	events = projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-2", ToolName: "Bash", ActivityKind: native.ActivityCommand, Input: map[string]any{"command": "ls"}})
	if len(events) != 4 || events[0].(map[string]any)["title"] != "Plan the reply before answering" || events[1].(map[string]any)["status"] != "working" || events[2].(map[string]any)["type"] != "tool.called" {
		t.Fatalf("the finished thinking was not titled before the tool: %v", events)
	}
	if next := projection.project(native.Event{Kind: native.EventReasoning, Body: "Next thought\n"}); len(next) != 1 || next[0].(map[string]any)["title"] != "Next thought" {
		t.Fatalf("the next thinking was not titled: %v", next)
	}

	// A bold heading is a title as soon as it closes.
	projection = eventProjection{operationID: "operation"}
	if bold := projection.project(native.Event{Kind: native.EventReasoning, Body: "**Plan the reply** before answering"}); len(bold) != 1 || bold[0].(map[string]any)["title"] != "Plan the reply" {
		t.Fatalf("the bold heading was not the title: %v", bold)
	}

	// A title quoting a secret it read is published redacted.
	for _, body := range []string{"Use Bearer fixture-token here\n", "Use Bearer fixture-token here"} {
		projection = eventProjection{operationID: "operation"}
		events = append(projection.project(native.Event{Kind: native.EventReasoning, Body: body}),
			projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "tool-3", ToolName: "read", ActivityKind: native.ActivityRead})...)
		titled := slices.IndexFunc(events, func(event any) bool { return event.(map[string]any)["title"] != nil })
		if titled < 0 || events[titled].(map[string]any)["title"] != "Use Bearer [REDACTED] here" {
			t.Fatalf("the title was not redacted: %v", events)
		}
	}
}

func TestThinkingCompletionAndToolCallStart(t *testing.T) {
	// Complete: true flushes a single line with no newline.
	projection := eventProjection{operationID: "operation"}
	first := projection.project(native.Event{Kind: native.EventReasoning, Body: "Check"})
	if len(first) != 1 || first[0].(map[string]any)["title"] != nil {
		t.Fatalf("thinking did not start untitled: %v", first)
	}
	if mid := projection.project(native.Event{Kind: native.EventReasoning, Body: " the files"}); len(mid) != 0 {
		t.Fatalf("single-line delta without newline titled early: %v", mid)
	}
	completed := projection.project(native.Event{Kind: native.EventReasoning, Complete: true})
	if len(completed) != 1 || completed[0].(map[string]any)["title"] != "Check the files" {
		t.Fatalf("complete reasoning did not flush single line: %v", completed)
	}

	// Already titled via newline does not duplicate on Complete: true, and resets for the next block.
	projection = eventProjection{operationID: "operation"}
	if titled := projection.project(native.Event{Kind: native.EventReasoning, Body: "First thought\nmore"}); len(titled) != 1 || titled[0].(map[string]any)["title"] != "First thought" {
		t.Fatalf("first block did not title on newline: %v", titled)
	}
	if ignored := projection.project(native.Event{Kind: native.EventReasoning, Body: "tail"}); len(ignored) != 0 {
		t.Fatalf("tail delta was published: %v", ignored)
	}
	if duplicate := projection.project(native.Event{Kind: native.EventReasoning, Complete: true}); len(duplicate) != 0 {
		t.Fatalf("complete reasoning duplicated newline title: %v", duplicate)
	}
	if pending := projection.project(native.Event{Kind: native.EventReasoning, Body: "Second thought"}); len(pending) != 0 {
		t.Fatalf("second block delta published before delimiter: %v", pending)
	}
	if second := projection.project(native.Event{Kind: native.EventReasoning, Complete: true}); len(second) != 1 || second[0].(map[string]any)["title"] != "Second thought" {
		t.Fatalf("second block did not title after Complete reset: %v", second)
	}

	// Empty or whitespace-only completion produces nothing and does not lock out later thinking.
	projection = eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventReasoning, Body: "   \t "})
	if blank := projection.project(native.Event{Kind: native.EventReasoning, Complete: true}); len(blank) != 0 {
		t.Fatalf("whitespace-only reasoning published a title: %v", blank)
	}
	if next := projection.project(native.Event{Kind: native.EventReasoning, Body: "Real thought\n"}); len(next) != 1 || next[0].(map[string]any)["title"] != "Real thought" {
		t.Fatalf("blank block locked out later thinking: %v", next)
	}

	// EventToolCallStart flushes pending single-line thinking and transitions to working.
	projection = eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventReasoning, Body: "Building SVG"})
	started := projection.project(native.Event{Kind: native.EventToolCallStart, InvocationID: "call-1", ToolName: "bash", ActivityKind: native.ActivityCommand})
	if len(started) != 3 || started[2].(map[string]any)["title"] != "compose_command" || started[0].(map[string]any)["title"] != "Building SVG" || started[1].(map[string]any)["status"] != "working" {
		t.Fatalf("tool call start did not flush thinking and switch to working: %v", started)
	}
	called := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "call-1", ToolName: "bash", ActivityKind: native.ActivityCommand, Input: map[string]any{"command": "ls"}})
	if len(called) != 3 || called[0].(map[string]any)["type"] != "activity.finished" || called[1].(map[string]any)["type"] != "tool.called" || called[2].(map[string]any)["type"] != "activity.started" {
		t.Fatalf("subsequent tool call re-emitted thinking/working: %v", called)
	}

	// EventToolCallStart transitions already-titled thinking to working without duplicating title.
	projection = eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventReasoning, Body: "Planning\nstep"})
	transitioned := projection.project(native.Event{Kind: native.EventToolCallStart, InvocationID: "call-2", ToolName: "bash"})
	if len(transitioned) != 2 || transitioned[0].(map[string]any)["status"] != "working" {
		t.Fatalf("tool call start did not transition titled thinking to working: %v", transitioned)
	}

	// An idle start has only the composition activity.
	projection = eventProjection{operationID: "operation"}
	if idle := projection.project(native.Event{Kind: native.EventToolCallStart, InvocationID: "call-3", ToolName: "bash"}); len(idle) != 1 || idle[0].(map[string]any)["title"] != "compose_tool" {
		t.Fatalf("tool call start emitted events while idle: %v", idle)
	}
}

func TestThinkingIdleFlush(t *testing.T) {
	// Pending single-line thinking flushes once with redaction and does not repeat on EventToolCall.
	projection := eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventReasoning, Body: "Use Bearer fixture-token here"})
	if projection.nextReasoningDeadline().IsZero() {
		t.Fatal("expected pending reasoning before flush")
	}
	flushed := projection.flushReasoningUntil(time.Time{})
	if len(flushed) != 1 || flushed[0].(map[string]any)["title"] != "Use Bearer [REDACTED] here" {
		t.Fatalf("idle flush did not publish redacted title: %v", flushed)
	}
	if !projection.nextReasoningDeadline().IsZero() {
		t.Fatal("pending reasoning remained after flush")
	}
	if again := projection.flushReasoningUntil(time.Time{}); len(again) != 0 {
		t.Fatalf("idle flush repeated title: %v", again)
	}
	called := projection.project(native.Event{Kind: native.EventToolCall, InvocationID: "call-1", ToolName: "bash", ActivityKind: native.ActivityCommand})
	if len(called) != 3 || called[0].(map[string]any)["status"] != "working" || called[1].(map[string]any)["type"] != "tool.called" {
		t.Fatalf("tool call after idle flush re-emitted thinking title: %v", called)
	}

	// EventToolCallStart after idle flush also avoids duplicating thinking title.
	projection = eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventReasoning, Body: "Drafting reply"})
	if got := projection.flushReasoningUntil(time.Time{}); len(got) != 1 || got[0].(map[string]any)["title"] != "Drafting reply" {
		t.Fatalf("flush = %v", got)
	}
	started := projection.project(native.Event{Kind: native.EventToolCallStart, InvocationID: "call-2", ToolName: "bash"})
	if len(started) != 2 || started[0].(map[string]any)["status"] != "working" {
		t.Fatalf("tool call start after idle flush = %v", started)
	}

	// Whitespace-only flush does not lock out subsequent thinking text.
	projection = eventProjection{operationID: "operation"}
	projection.project(native.Event{Kind: native.EventReasoning, Body: "   "})
	if blank := projection.flushReasoningUntil(time.Time{}); len(blank) != 0 {
		t.Fatalf("whitespace flush emitted %v", blank)
	}
	if next := projection.project(native.Event{Kind: native.EventReasoning, Body: "Actual plan\n"}); len(next) != 1 || next[0].(map[string]any)["title"] != "Actual plan" {
		t.Fatalf("whitespace flush locked out subsequent thinking: %v", next)
	}
}
