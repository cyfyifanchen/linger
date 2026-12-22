import { RefreshIcon, ViewIcon, ViewOffIcon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { settingsCardClassName } from "@/features/settings/settings-ui";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { ByokCombobox } from "./byok-combobox";
import {
  byokContextLabel,
  formatByokFullUrl,
  normalizeByokFullUrl,
  parseByokFullUrl,
} from "./byok-endpoint";
import { byokFailureCopy, byokProtocolLabels } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import { invalidateOfflineComputer } from "./local-models-queries";
import type { ModelSourceSwitcher } from "./model-source-panel";
import {
  type ByokEndpointInput,
  type ByokInput,
  type ByokTestRequest,
  listByokModels,
  type ModelSourceStatus,
  testByokEndpoint,
} from "./model-source-queries";

function sameEndpointOrigin(
  savedUrl: string | undefined,
  nextOrigin: string | undefined,
) {
  const trimmedSaved = savedUrl?.trim();
  if (!trimmedSaved || !nextOrigin) return false;
  try {
    return new URL(trimmedSaved).origin === nextOrigin;
  } catch {
    return false;
  }
}

const failureCopy = (error: unknown, t: Translate) =>
  error instanceof TeamHubError
    ? byokFailureCopy(error.code, error.message, t)
    : byokFailureCopy(undefined, "", t);

function abortController(ref: { current: AbortController | null }) {
  ref.current?.abort();
  ref.current = null;
}

export interface ByokDraftState {
  apiKey: string;
  configRevision?: string;
  editing: boolean;
  modelId: string;
  supportsVision: boolean;
  urlValue: string;
}

export function initialByokDraft(status: ModelSourceStatus): ByokDraftState {
  const saved = status.byok;
  const initialUrl = formatByokFullUrl(saved);
  const initialModelId = saved.model_id ?? "";
  const hasSavedConfig = Boolean(
    saved.configured && initialUrl && initialModelId,
  );
  return {
    apiKey: "",
    ...(saved.config_revision ? { configRevision: saved.config_revision } : {}),
    editing: !hasSavedConfig,
    modelId: initialModelId,
    supportsVision: saved.supports_vision === true,
    urlValue: initialUrl,
  };
}

export function isByokDraftDirty(
  draft: ByokDraftState,
  status: ModelSourceStatus,
): boolean {
  if (!draft.editing) return false;
  const baseline = initialByokDraft(status);
  return (
    draft.urlValue !== baseline.urlValue ||
    draft.modelId !== baseline.modelId ||
    (status.byok.supports_vision !== undefined &&
      draft.supportsVision !== baseline.supportsVision) ||
    draft.apiKey !== baseline.apiKey
  );
}

type ByokDraftAction =
  | { type: "normalizeUrl" }
  | { type: "setApiKey"; value: string }
  | { type: "setModelId"; value: string }
  | { type: "setUrl"; value: string }
  | { type: "setVision"; value: boolean }
  | { type: "trimModelId" };

function byokDraftReducer(
  state: ByokDraftState,
  action: ByokDraftAction,
): ByokDraftState {
  switch (action.type) {
    case "setUrl":
      return {
        ...state,
        urlValue: action.value,
        supportsVision:
          state.supportsVision &&
          normalizeByokFullUrl(action.value) ===
            normalizeByokFullUrl(state.urlValue),
      };
    case "normalizeUrl":
      return { ...state, urlValue: normalizeByokFullUrl(state.urlValue) };
    case "setApiKey":
      return { ...state, apiKey: action.value, supportsVision: false };
    case "setModelId":
      return {
        ...state,
        modelId: action.value,
        supportsVision:
          state.supportsVision && action.value.trim() === state.modelId.trim(),
      };
    case "setVision":
      return { ...state, supportsVision: action.value };
    case "trimModelId":
      return { ...state, modelId: state.modelId.trim() };
  }
}

/**
 * The person's own endpoint, edited in place as one full URL, an API key, and
 * a model ID. The API key goes
 * to the Computer, which keeps it private; Linger never shows it again.
 */
export function ByokPanel({
  computerId,
  disabled,
  draft,
  onDraftChange,
  status,
  switcher,
  tenantId,
}: {
  computerId: string;
  disabled: boolean;
  /** Preserved form state across Local model ↔ BYOK tab switches on one Computer. */
  draft?: ByokDraftState;
  onDraftChange: (draft: ByokDraftState | null) => void;
  status: ModelSourceStatus;
  switcher: ModelSourceSwitcher;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const saved = status.byok;
  const initialDraft = initialByokDraft(status);
  const initialUrl = initialDraft.urlValue;
  const hasSavedConfig = !initialDraft.editing;
  const currentDraft = draft ?? initialDraft;
  const { apiKey, modelId, supportsVision, urlValue } = currentDraft;
  const canSetVision = saved.supports_vision !== undefined;

  function dispatchDraft(action: ByokDraftAction) {
    const next = { ...byokDraftReducer(currentDraft, action), editing: true };
    onDraftChange(isByokDraftDirty(next, status) ? next : null);
  }

  const [apiKeyVisible, setApiKeyVisible] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const ids = useId();

  const parsedUrl = parseByokFullUrl(
    urlValue,
    saved.configured ? saved : undefined,
  );
  const urlInvalid = urlValue.trim() !== "" && !parsedUrl;
  // Never reuse a saved key when the owner points BYOK at a different host.
  const canReuseSavedKey =
    saved.key_saved &&
    (!saved.base_url || sameEndpointOrigin(saved.base_url, parsedUrl?.origin));

  const address: ByokEndpointInput | null = parsedUrl
    ? {
        base_url: parsedUrl.baseUrl,
        endpoint: parsedUrl.endpoint,
        path: parsedUrl.path,
        protocol: parsedUrl.protocol,
        ...(apiKey
          ? { api_key: apiKey }
          : { reuse_saved_key: canReuseSavedKey }),
      }
    : null;
  const trimmedModelId = modelId.trim();
  const input: ByokInput | null = address
    ? { ...address, model_id: trimmedModelId }
    : null;
  // The Computer decides whether the endpoint needs a key: one on this
  // computer or the local network may have none.
  const complete = Boolean(input && trimmedModelId !== "");
  const active = status.mode === "byok";
  const dirty = isByokDraftDirty(currentDraft, status);

  const modelsAbortRef = useRef<AbortController | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      abortController(modelsAbortRef);
      abortController(testAbortRef);
    },
    [],
  );

  function syncOfflineIfNeeded(error: unknown) {
    if (
      error instanceof TeamHubError &&
      error.code === "LOCAL_COMPUTER_OFFLINE"
    ) {
      void invalidateOfflineComputer(queryClient, tenantId, computerId);
    }
  }

  const models = useMutation({
    mutationFn: async (body: ByokEndpointInput) => {
      abortController(modelsAbortRef);
      const controller = new AbortController();
      modelsAbortRef.current = controller;
      try {
        return await listByokModels(
          client,
          tenantId,
          computerId,
          body,
          controller.signal,
        );
      } catch (error) {
        if (!controller.signal.aborted) syncOfflineIfNeeded(error);
        throw error;
      } finally {
        if (modelsAbortRef.current === controller) {
          modelsAbortRef.current = null;
        }
      }
    },
  });
  const test = useMutation({
    mutationFn: async (body: ByokTestRequest) => {
      abortController(testAbortRef);
      const controller = new AbortController();
      testAbortRef.current = controller;
      try {
        return await testByokEndpoint(
          client,
          tenantId,
          computerId,
          body,
          controller.signal,
        );
      } catch (error) {
        if (!controller.signal.aborted) syncOfflineIfNeeded(error);
        throw error;
      } finally {
        if (testAbortRef.current === controller) {
          testAbortRef.current = null;
        }
      }
    },
  });
  const listed = models.data?.models ?? [];
  const modelOptions = listed.map((model) => ({
    detail:
      [
        model.name,
        model.context_window
          ? byokContextLabel(model.context_window, t)
          : undefined,
      ]
        .filter(Boolean)
        .join(" · ") || undefined,
    value: model.id,
  }));

  function resetTest() {
    abortController(testAbortRef);
    test.reset();
  }
  function resetAll() {
    abortController(modelsAbortRef);
    models.reset();
    setMenuOpen(false);
    resetTest();
  }

  function submitByok() {
    if (!input || !parsedUrl) return;
    abortController(modelsAbortRef);
    if (models.isPending) models.reset();
    abortController(testAbortRef);
    if (test.isPending) test.reset();
    const directPi = status.direct_pi === true;
    const legacyRuntime =
      !directPi &&
      status.mode === "byok" &&
      saved.configured &&
      normalizeByokFullUrl(urlValue) === initialUrl
        ? status.runtime
        : parsedUrl.protocol === "anthropic"
          ? "claude"
          : parsedUrl.protocol === "openai-responses"
            ? "codex"
            : "pi";
    const isVisionOnlyEdit =
      active &&
      directPi &&
      canSetVision &&
      hasSavedConfig &&
      dirty &&
      apiKey === "" &&
      normalizeByokFullUrl(urlValue) === initialUrl &&
      trimmedModelId === initialDraft.modelId &&
      supportsVision !== initialDraft.supportsVision;
    const draftRevision = currentDraft.configRevision;
    const guardSavedConfig =
      !isVisionOnlyEdit &&
      canSetVision &&
      apiKey === "" &&
      Boolean(draftRevision);
    const submitByokInput: ByokInput = canSetVision
      ? { ...input, supports_vision: supportsVision }
      : input;
    switcher.request(
      {
        byok: submitByokInput,
        mode: "byok",
        runtime: directPi ? "pi" : legacyRuntime,
      },
      {
        capabilityOnly: isVisionOnlyEdit,
        expectedConfigRevision:
          isVisionOnlyEdit || guardSavedConfig ? draftRevision : undefined,
        supportsCapabilityOnly: canSetVision,
      },
    );
  }

  function save(event: FormEvent) {
    event.preventDefault();
    submitByok();
  }

  function runTest() {
    if (!input) return;
    test.mutate({ byok: input });
  }

  function cancelEditing() {
    setApiKeyVisible(false);
    onDraftChange(null);
    resetAll();
  }

  // The last test answers in place until the input it describes changes.
  const testResultNode = test.isSuccess ? (
    <p className="truncate text-xs text-muted-foreground" role="status">
      {t(m.byokConnected)}
    </p>
  ) : test.isError ? (
    <p
      className="text-xs text-app-danger [overflow-wrap:anywhere]"
      role="alert"
    >
      {t(m.byokCouldNotConnect)}: {failureCopy(test.error, t)}
    </p>
  ) : null;

  const urlHintId = `${ids}-url-hint`;
  const modelHintId = `${ids}-model-hint`;

  // One endpoint per Computer, so its settings are the page: no summary to
  // open, and Save appears once something changes.
  return (
    <form aria-label={t(m.modeByok)} onSubmit={save}>
      <div className={settingsCardClassName}>
        <ByokRow
          description={
            parsedUrl ? byokProtocolLabels[parsedUrl.protocol] : undefined
          }
          htmlFor={`${ids}-url`}
          label={t(m.byokUrl)}
        >
          <input
            aria-describedby={urlInvalid ? urlHintId : undefined}
            aria-invalid={urlInvalid || undefined}
            autoComplete="off"
            className="ui-field-control ui-field-quiet w-full text-sm"
            disabled={disabled}
            id={`${ids}-url`}
            inputMode="url"
            onBlur={() => dispatchDraft({ type: "normalizeUrl" })}
            onChange={(event) => {
              dispatchDraft({ type: "setUrl", value: event.target.value });
              resetAll();
            }}
            placeholder="https://api.openai.com/v1/chat/completions"
            spellCheck={false}
            value={urlValue}
          />
          {urlInvalid ? (
            <p className="mt-1.5 text-xs text-app-danger" id={urlHintId}>
              {t(m.byokUrlInvalid)}
            </p>
          ) : null}
        </ByokRow>

        <ByokRow htmlFor={`${ids}-key`} label={t(m.apiKey)}>
          <div className="relative">
            <input
              autoComplete="new-password"
              className="ui-field-control ui-field-quiet w-full pr-9 text-sm"
              disabled={disabled}
              id={`${ids}-key`}
              onChange={(event) => {
                dispatchDraft({ type: "setApiKey", value: event.target.value });
                resetAll();
              }}
              placeholder={canReuseSavedKey ? t(m.keySavedHint) : undefined}
              type={apiKeyVisible ? "text" : "password"}
              value={apiKey}
            />
            {apiKey ? (
              <button
                aria-label={t(
                  apiKeyVisible ? m.byokMaskApiKey : m.byokShowApiKey,
                )}
                aria-pressed={apiKeyVisible}
                className="absolute inset-y-0 right-1 my-auto grid size-7 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                disabled={disabled}
                onClick={() => setApiKeyVisible((visible) => !visible)}
                title={t(apiKeyVisible ? m.byokMaskApiKey : m.byokShowApiKey)}
                type="button"
              >
                <Icon icon={apiKeyVisible ? ViewOffIcon : ViewIcon} size={14} />
              </button>
            ) : null}
          </div>
        </ByokRow>

        <ByokRow htmlFor={`${ids}-model`} label={t(m.model)}>
          <ByokCombobox
            aria-describedby={models.isError ? modelHintId : undefined}
            disabled={disabled}
            id={`${ids}-model`}
            label={t(m.model)}
            onCommit={() => dispatchDraft({ type: "trimModelId" })}
            onOpenChange={setMenuOpen}
            onValueChange={(value) => {
              dispatchDraft({ type: "setModelId", value });
              resetTest();
            }}
            open={menuOpen}
            options={modelOptions}
            placeholder="provider/model-name"
            trailing={
              <Button
                aria-busy={models.isPending || undefined}
                aria-label={t(m.listModels)}
                disabled={disabled || !address || models.isPending}
                onClick={() => {
                  if (!address) return;
                  models.mutate(address, {
                    onSuccess: () => setMenuOpen(true),
                  });
                }}
                className="size-7!"
                size="compactIcon"
                title={t(m.listModels)}
                tone="ghost"
              >
                {models.isPending ? (
                  <Spinner size={14} />
                ) : (
                  <Icon icon={RefreshIcon} size={14} />
                )}
              </Button>
            }
            value={modelId}
          />
          {models.isError ? (
            <p
              className="mt-1.5 text-xs text-app-danger [overflow-wrap:anywhere]"
              id={modelHintId}
            >
              {failureCopy(models.error, t)}
            </p>
          ) : null}
        </ByokRow>

        {canSetVision ? (
          <label className="flex min-h-14 items-center gap-4 px-4 py-3">
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">
                {t(m.byokVision)}
              </span>
              <span
                className="mt-0.5 block text-xs leading-relaxed text-muted-foreground"
                id={`${ids}-vision-hint`}
              >
                {t(m.byokVisionHint)}
              </span>
            </span>
            <input
              aria-describedby={`${ids}-vision-hint`}
              aria-label={t(m.byokVision)}
              checked={supportsVision}
              className="agent-connector-switch"
              disabled={disabled || !complete}
              onChange={(event) => {
                dispatchDraft({
                  type: "setVision",
                  value: event.target.checked,
                });
              }}
              role="switch"
              type="checkbox"
            />
          </label>
        ) : null}
      </div>

      <div className="mt-3 flex min-h-7 items-center gap-2 px-1">
        <div className="min-w-0 flex-1">{testResultNode}</div>
        <Button
          disabled={disabled || !complete}
          loading={test.isPending}
          onClick={runTest}
          size="compact"
          tone="subtle"
        >
          {t(m.byokTest)}
        </Button>
        {dirty && hasSavedConfig ? (
          <Button
            disabled={disabled}
            onClick={cancelEditing}
            size="compact"
            tone="ghost"
          >
            {t(commonMessages.cancel)}
          </Button>
        ) : null}
        {dirty || !hasSavedConfig ? (
          <Button
            disabled={disabled || !complete}
            loading={switcher.pending?.mode === "byok"}
            size="compact"
            tone="primary"
            type="submit"
          >
            {t(active ? commonMessages.save : m.saveAndSwitch)}
          </Button>
        ) : !active ? (
          <Button
            disabled={disabled || !complete}
            loading={switcher.pending?.mode === "byok"}
            onClick={submitByok}
            size="compact"
            tone="primary"
          >
            {t(m.switchModel)}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** A BYOK setting laid out like every other Settings row. */
function ByokRow({
  children,
  description,
  htmlFor,
  label,
}: {
  children: ReactNode;
  description?: string;
  htmlFor: string;
  label: string;
}) {
  // A SettingRow whose label is a <label>: fields are 36px, so the padding is
  // trimmed to keep the row at the shared 56px.
  return (
    <div className="flex min-h-14 flex-col gap-3 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <label
          className="block text-sm font-medium text-foreground"
          htmlFor={htmlFor}
        >
          {label}
        </label>
        {description ? (
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="w-full shrink-0 sm:w-[26rem]">{children}</div>
    </div>
  );
}
