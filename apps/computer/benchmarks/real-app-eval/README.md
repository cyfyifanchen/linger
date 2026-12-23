# Real-Application 3-OS CUA & Browser-Use Evaluation Suite

Unified, zero-hardcoded-path evaluation harness for measuring Linger's real
desktop and browser workflows across **macOS**, **Windows 11**, and **Linux**
on both **large models** (`gpt-6.2-sol @ low`) and **local vision models**
(`Inkling-2-Mini-UD-Q4_K_M`).

For deterministic synthetic benchmarks (Tier 0-3), see
[`../ui-benchmark/README.md`](../ui-benchmark/README.md).

## Layout

- `lib/env.mjs`: Environment, binary, remote SSH host, and local-model discovery
  (all outputs go to `LINGER_EVAL_OUT_DIR`, defaulting to `$TMPDIR/linger-real-app-eval`).
- `lib/stats.mjs`: Deterministic SHA-256 ~30% hold-out split, `pass@1`, `pass^k`,
  Wilson 95% confidence intervals, 4-phase timing split, and V5 gate evaluation.
- `lib/taxonomy.mjs`: Automated 8-bucket failure attribution (`routing`,
  `grounding`, `observation_truncation`, `wait_timing`, `state_loss`,
  `tool_error`, `model_reasoning`, `env_flake`), KV prefix hit ratios
  (`cache_n / prompt_n`), and `UPPER_SNAKE` error-code aggregation.
- `lib/harness_lib.mjs`: Focus monitoring, read-only vs mutation shell-cheat
  classification, shared Codex rollout inspection, and Markdown scorecard rendering.
- `lib/remote_lib.mjs`: Cross-OS SSH staging and tunnel management, local/remote
  `TestUIBenchmarkHost` lifecycle, remote `llama-server` lifecycle (`-c 24576 -np 1`),
  model KV/token proxy spy, and Pi/Codex executors.
- `lib/product_chain.mjs`: Real product-chain driver (TeamHub Room API +
  disposable Agent lifecycle + `node-services.log` and time-windowed
  `computer-daemon.log` harvesting) and genuine `node-services` developer-prompt
  and bootstrap built-in Skill catalog exporter.
- `lib/fixture_common.mjs`: Shared OS-agnostic nonce, SHA-256, PNG, trace-input
  filtering, UI tool evidence, and Windows Task Scheduler XML helpers.
- `lib/macos_fixtures.mjs`: Shared macOS application state isolation, PNG/PDF
  fixture generators, and trace inspection helpers.
- `lib/win11_fixtures.mjs` / `lib/linux_fixtures.mjs`: Windows 11 interactive
  console pre-flight, Notepad `TabState` cleanup, pure-Node PNG helpers, and
  Linux X11 / GTK3 / AT-SPI fixture lifecycle (`suites/linux_gtk_fixtures.py`).
- `lib/trace_diff.mjs`: Side-by-side Codex vs Linger trace gap analyzer CLI.
- `suites/`: Pluggable OS, negative/safety (`E4`), and live SaaS canary (`E5`)
  scenario modules discovered dynamically through `suites/index.mjs` (including
  `macos_core.mjs` `S1-S14`, `macos_daily.mjs` `M1-M12`, `win11_daily.mjs`
  `W1-W10`, `linux_daily.mjs` `L1-L8`, `negative_safety.mjs` `N1-N10`, and
  `live_web_saas.mjs` `T4-X`, `T4-STRIPE`, `T4-GA4`).
- `runners/`: `run_ab.mjs`, `run_small_model.mjs` (supports `--engine` and
  `--quantization` metadata overrides with automatic endpoint/model inference),
  `run_3os.mjs`, and `summarize_3os.mjs`.

## Reading a 3-OS scorecard

`run_3os.mjs` requires both a passing summary and successful platform runners.
When a runner fails after producing a report, its trials still count toward
pooled metrics. The scorecard marks the row with `runnerFailed: true` in JSON
and names the runner under **Blockers**. A missing report is a blocked leg.

For manual rescoring, `summarize_3os.mjs --input` evaluates the supplied data
without inferring process exits from saved gates. Use `--failed-input` in place
of `--input` for a single V5 report from a known failed run. Dry runs and
overlays do not represent a single executed run.

## Self-Tests

```bash
node --test apps/computer/benchmarks/real-app-eval/test_real_app_eval.mjs
```

## Common Environment Variables

- `LINGER_EVAL_OUT_DIR`: Output directory for scorecards and traces (never inside
  the Git workspace).
- `LINGER_TOOLS_DIR`: Path to staged `computer-tools` directory.
- `LINGER_WIN_HOST` / `LINGER_LINUX_HOST` / `LINGER_M5_HOST`: SSH `user@host`
  targets for remote 3-OS runs.
- `LLAMA_BASE` / `LLAMA_PORT` / `LINGER_LOCAL_MODEL` / `LINGER_LLAMA_CTX`:
  Local model server endpoint and fixed context parameters.
- `LINGER_EVAL_TEAMHUB_URL` / `LINGER_EVAL_OWNER_FILE` / `LINGER_EVAL_COMPUTER_ID`:
  Target loopback TeamHub origin, owner credentials file, and online Local
  Computer ID for `--chain product` runs.
- `LINGER_BAMBU_MODEL` / `LINGER_PREVIEW_SAMPLE`: Optional custom 3MF and PNG
  fixture paths for macOS Bambu Studio (`S1`, `M3`) and Preview (`S4`) suites.
- `LINGER_ENABLE_LARK_EVAL` / `LINGER_LARK_SAFE_CHAT` /
  `LINGER_ENABLE_PERSONAL_PIM_EVAL` / `LINGER_ENABLE_EVERYDAY_CHROME_EVAL`:
  Explicit opt-in gates (`"1"`) for live signed-in Lark (`M1`, `M2`), Calendar
  and Notes (`M6`, `M7`), and everyday Chrome (`S5`) scenarios.
- `LINGER_ENABLE_LIVE_CANARY` / `LINGER_E5_AUTH_MANIFEST` /
  `LINGER_E5_X_AUTH_READY` / `LINGER_E5_STRIPE_TEST_READY` /
  `LINGER_E5_STRIPE_KEY_HINT` / `LINGER_E5_GA4_AUTH_READY` / `LINGER_MCP_URL`:
  Explicit opt-in flags, session readiness controls, and everyday-Chrome-paired
  MCP endpoint (`--mcp-url` or `LINGER_MCP_URL`) for `E5` observational live
  SaaS canaries (`T4-X`, `T4-STRIPE`, `T4-GA4` via `--include-canary`).
