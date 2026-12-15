import type {
  PluginDiagnostic,
  ByokModelList,
  ByokTestResult,
  CapabilityPlugin,
  CapabilityPluginFailed,
  CapabilityPluginSucceeded,
  CapabilityDownloadSourceFailed,
  CapabilityDownloadSourceSucceeded,
  CapabilityBrowserConnected,
  CapabilityBrowserFailed,
  CapabilityComputerPermissionFailed,
  CapabilityComputerPermissionSucceeded,
  CapabilityModelSourceFailed,
  CapabilityModelSourceSucceeded,
  CapabilityRuntimeSetupFailed,
  CapabilityRuntimeSetupSucceeded,
  CapabilitySkillsScanned,
  DaemonToAgentEnvelope,
  DownloadSourceState,
  LocalSkillCommandIdentity,
  ModelSourceStatus,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import {
  FIRST_LOCAL_PLUGIN_COMPUTER_VERSION,
  FIRST_BROWSER_PAIRING_COMPUTER_VERSION,
  FIRST_BYOK_CONCURRENCY_COMPUTER_VERSION,
  FIRST_BYOK_ENDPOINT_COMPUTER_VERSION,
  FIRST_DOWNLOAD_SOURCE_COMPUTER_VERSION,
  FIRST_MODEL_SOURCE_COMPUTER_VERSION,
  FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
  isComputerVersionAtLeast,
  LocalPluginError,
  LocalBrowserConnectionError,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalComputerPermissionError,
  LocalDownloadSourceError,
  LocalModelSourceError,
  LocalRuntimeSetupError,
  LocalSkillOperationError,
  type LocalPluginConfigureCommand,
  type LocalBrowserConnectionCommand,
  type LocalBrowserConnectionStatus,
  type LocalComputerPermissionCommand,
  type LocalComputerPermissionStatus,
  type LocalDownloadSourceCommand,
  type LocalModelSourceCommand,
  type LocalRuntimeSetupCommand,
  type LocalRuntimeSetupStatus,
  type LocalSkillScanCommand,
  type LocalSkillScanResult,
} from "./local-computer-management.js";
import { isServingConnection } from "./runner-connections.js";
import type {
  ConnectedRunner,
  LocalSkillOutcome,
  RunnerGatewayContext,
  RunnerGatewayControllers,
} from "./runner-gateway-context.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";

interface OwnerCommand {
  readonly computerId: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly signal?: AbortSignal;
}

interface CommandWaiter<Outcome, Target> {
  readonly connection: ConnectedRunner;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly target: Target;
  readonly resolve: (outcome: Outcome) => void;
  readonly reject: (error: unknown) => void;
}

export class RunnerLocalCapabilities {
  readonly #localSkillWaiters = new Map<
    string,
    Set<{
      readonly connection: ConnectedRunner;
      resolve(outcome: LocalSkillOutcome): void;
      reject(error: unknown): void;
    }>
  >();

  readonly #browserWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityBrowserConnected | CapabilityBrowserFailed,
      Pick<LocalBrowserConnectionCommand, "action">
    >
  >();
  readonly #permissionWaiters = new Map<
    string,
    CommandWaiter<
      | CapabilityComputerPermissionSucceeded
      | CapabilityComputerPermissionFailed,
      Pick<LocalComputerPermissionCommand, "action">
    >
  >();
  readonly #downloadSourceWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityDownloadSourceSucceeded | CapabilityDownloadSourceFailed,
      Pick<LocalDownloadSourceCommand, "action">
    >
  >();
  readonly #modelSourceWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityModelSourceSucceeded | CapabilityModelSourceFailed,
      Pick<LocalModelSourceCommand, "action">
    >
  >();
  readonly #localPluginWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityPluginSucceeded | CapabilityPluginFailed,
      Pick<CapabilityPlugin, "action" | "plugin_id" | "fingerprint">
    >
  >();
  readonly #runtimeSetupWaiters = new Map<
    string,
    CommandWaiter<
      CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed,
      Pick<LocalRuntimeSetupCommand, "action" | "runtime">
    >
  >();

  constructor(
    private readonly context: RunnerGatewayContext,
    private readonly owners: Pick<RunnerGatewayControllers, "connections">,
  ) {}

  /**
   * Sends one browser connection command and waits for its outcome. The
   * extension token travels only inside the envelope; it is never logged,
   * stored, or echoed back.
   */
  async connectLocalBrowser(
    command: LocalBrowserConnectionCommand,
  ): Promise<LocalBrowserConnectionStatus> {
    const connection = this.#requireOwnerConnection(command);
    if (!connection.capabilities.has("browser_connection")) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to connect the user's browser",
      );
    }
    if (
      (command.action === "start_pairing" ||
        command.action === "cancel_pairing") &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_BROWSER_PAIRING_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to pair the Linger Chrome extension",
      );
    }
    if (
      (command.action === "configure") !==
      (command.extensionToken !== undefined)
    ) {
      throw new LocalBrowserConnectionError(
        "BROWSER_CONNECTION_INVALID",
        "Only configure carries an extension token",
        false,
      );
    }
    const result = await this.#sendCommand(
      this.#browserWaiters,
      connection,
      command,
      {
        kind: "browser_connect",
        target: { action: command.action },
        fields: {
          ...(command.profile ? { profile: command.profile } : {}),
          ...(command.extensionToken !== undefined
            ? { extension_token: command.extensionToken }
            : {}),
        },
        timeoutMs: BROWSER_CONNECTION_TIMEOUT_MS,
        timeoutError: () =>
          new LocalBrowserConnectionError(
            "BROWSER_CONNECTION_TIMEOUT",
            "Local Computer did not answer the browser connection command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalBrowserConnectionError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.status;
  }

  /** Sends one macOS permission command and waits for the resulting status. */
  async computerPermissions(
    command: LocalComputerPermissionCommand,
  ): Promise<LocalComputerPermissionStatus> {
    const connection = this.#requireOwnerConnection(command);
    if (!connection.capabilities.has("computer_permissions")) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to manage macOS permissions",
      );
    }
    if (
      (command.action === "status") !== (command.subject === undefined) ||
      (command.action === "prompt" || command.action === "open_settings") !==
        (command.permission !== undefined)
    ) {
      throw new LocalComputerPermissionError(
        "COMPUTER_PERMISSION_INVALID",
        "Only prompt and open_settings name a permission, and only status omits the subject",
        false,
      );
    }
    const result = await this.#sendCommand(
      this.#permissionWaiters,
      connection,
      command,
      {
        kind: "computer_permission",
        target: { action: command.action },
        fields: {
          ...(command.subject ? { subject: command.subject } : {}),
          ...(command.permission ? { permission: command.permission } : {}),
        },
        timeoutMs: COMPUTER_PERMISSION_TIMEOUT_MS,
        timeoutError: () =>
          new LocalComputerPermissionError(
            "COMPUTER_PERMISSION_TIMEOUT",
            "Local Computer did not answer the permission command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalComputerPermissionError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.status;
  }

  /**
   * Sends one model-source status, test, models, or apply command to the Computer.
   * API keys stay strictly inside the transient envelope and are never logged,
   * stored, or echoed back.
   */
  async modelSource(command: LocalModelSourceCommand): Promise<{
    readonly status?: ModelSourceStatus;
    readonly testResult?: ByokTestResult;
    readonly modelList?: ByokModelList;
  }> {
    const connection = this.#requireOwnerConnection(command);
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_MODEL_SOURCE_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to switch model sources",
      );
    }
    if (
      command.byok &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_BYOK_ENDPOINT_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to use a BYOK endpoint",
      );
    }
    if (
      command.byok?.concurrency !== undefined &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_BYOK_CONCURRENCY_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to configure BYOK concurrency",
      );
    }
    if (
      command.runtime === "antigravity" &&
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to use Antigravity as a model source",
      );
    }
    const timeoutMs =
      command.action === "apply"
        ? MODEL_SOURCE_APPLY_TIMEOUT_MS
        : MODEL_SOURCE_STATUS_TIMEOUT_MS;
    const result = await this.#sendCommand(
      this.#modelSourceWaiters,
      connection,
      command,
      {
        kind: "model_source",
        target: { action: command.action },
        fields: {
          ...(command.mode ? { mode: command.mode } : {}),
          ...(command.runtime ? { runtime: command.runtime } : {}),
          ...(command.localModelId
            ? { local_model_id: command.localModelId }
            : {}),
          ...(command.byok ? { byok: command.byok } : {}),
        },
        timeoutMs,
        timeoutError: () =>
          new LocalModelSourceError(
            "MODEL_SOURCE_TIMEOUT",
            "Local Computer did not answer the model source command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalModelSourceError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return {
      ...(result.status ? { status: result.status } : {}),
      ...(result.test_result ? { testResult: result.test_result } : {}),
      ...(result.model_list ? { modelList: result.model_list } : {}),
    };
  }

  async downloadSource(
    command: LocalDownloadSourceCommand,
  ): Promise<DownloadSourceState> {
    const connection = this.#requireOwnerConnection(command);
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_DOWNLOAD_SOURCE_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to change its download source",
      );
    }
    const timeoutMs = 15_000;
    const result = await this.#sendCommand(
      this.#downloadSourceWaiters,
      connection,
      command,
      {
        kind: "download_source",
        target: { action: command.action },
        fields: {
          ...(command.preference ? { preference: command.preference } : {}),
        },
        timeoutMs,
        timeoutError: () =>
          new LocalDownloadSourceError(
            "DOWNLOAD_SOURCE_TIMEOUT",
            "Local Computer did not answer the download source command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalDownloadSourceError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.download_source;
  }

  /**
   * Sends one owner-scoped local plugin configuration command to the Computer.
   * Allowlisted secret values travel only inside the transient envelope and are
   * never logged, stored in TeamHub, or echoed back.
   */
  async configurePlugin(
    command: LocalPluginConfigureCommand,
  ): Promise<PluginDiagnostic> {
    const connection = this.#requireOwnerConnection(command);
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_LOCAL_PLUGIN_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to configure external local plugins",
      );
    }
    const result = await this.#sendCommand(
      this.#localPluginWaiters,
      connection,
      command,
      {
        kind: "local_plugin",
        target: {
          action: "configure",
          plugin_id: command.pluginId,
          ...(command.fingerprint ? { fingerprint: command.fingerprint } : {}),
        },
        fields: {
          ...(command.enabled !== undefined
            ? { enabled: command.enabled }
            : {}),
          ...(command.allowUnverified !== undefined
            ? { allow_unverified: command.allowUnverified }
            : {}),
          ...(command.disconnectConnector
            ? { disconnect_connector: command.disconnectConnector }
            : {}),
          ...(command.authorizeConnector
            ? { authorize_connector: command.authorizeConnector }
            : {}),
          ...(command.uninstall ? { uninstall: true } : {}),
          ...(command.envEntries && command.envEntries.length > 0
            ? { env_entries: [...command.envEntries] }
            : {}),
          ...(command.clearEnvKeys && command.clearEnvKeys.length > 0
            ? { clear_env_keys: [...command.clearEnvKeys] }
            : {}),
        },
        timeoutMs: LOCAL_PLUGIN_TIMEOUT_MS,
        timeoutError: () =>
          new LocalPluginError(
            "LOCAL_PLUGIN_TIMEOUT",
            "Local Computer did not answer the local plugin command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalPluginError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.plugin;
  }

  /** Sends one managed runtime setup command (status, install, login, submit_code, cancel). */
  async runtimeSetup(
    command: LocalRuntimeSetupCommand,
  ): Promise<LocalRuntimeSetupStatus> {
    const connection = this.#requireOwnerConnection(command);
    if (
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_RUNTIME_SETUP_COMPUTER_VERSION,
      )
    ) {
      throw new LocalComputerCapabilityError(
        "Local Computer must be upgraded to run one-click runtime setup",
      );
    }
    const result = await this.#sendCommand(
      this.#runtimeSetupWaiters,
      connection,
      command,
      {
        kind: "runtime_setup",
        target: { runtime: command.runtime, action: command.action },
        fields: {
          ...(command.method ? { method: command.method } : {}),
          ...(command.code ? { code: command.code } : {}),
        },
        timeoutMs: RUNTIME_SETUP_TIMEOUT_MS,
        timeoutError: () =>
          new LocalRuntimeSetupError(
            "RUNTIME_SETUP_TIMEOUT",
            "Local Computer did not answer the runtime setup command",
            true,
          ),
      },
    );
    if (result.outcome === "failed") {
      throw new LocalRuntimeSetupError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.status;
  }

  /** Fails every browser, permission, model-source, download-source, runtime-setup, and local-skill command waiting on this connection. */
  rejectConnectionWaiters(connection: ConnectedRunner): void {
    for (const waiters of [
      this.#browserWaiters,
      this.#permissionWaiters,
      this.#modelSourceWaiters,
      this.#downloadSourceWaiters,
      this.#localPluginWaiters,
      this.#runtimeSetupWaiters,
    ]) {
      for (const [commandId, waiter] of waiters) {
        if (waiter.connection !== connection) continue;
        waiters.delete(commandId);
        waiter.reject(new LocalComputerOfflineError());
      }
    }
    for (const [commandId, waiters] of this.#localSkillWaiters) {
      for (const waiter of [...waiters]) {
        if (waiter.connection !== connection) continue;
        waiter.reject(new LocalComputerOfflineError());
      }
      if (waiters.size === 0) this.#localSkillWaiters.delete(commandId);
    }
  }

  async scanLocalSkills(
    command: LocalSkillScanCommand,
  ): Promise<LocalSkillScanResult> {
    const connection = this.#requireOwnerConnection(command);
    if (!connection.hello.runtimes.includes(command.runtimeType)) {
      throw new LocalComputerCapabilityError(
        `Local Computer does not support Runtime "${command.runtimeType}"`,
      );
    }
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "skills_scan",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: command.commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: command.expiresAt,
      scan_id: command.scanId,
      runtime_type: command.runtimeType,
    });
    if (envelope.type !== "execute" || envelope.kind !== "skills_scan") {
      throw new RunnerGatewayProtocolError("Invalid Local Skill scan command");
    }
    const outcome = this.#waitForLocalSkillOutcome(
      command.commandId,
      connection,
      command.expiresAt,
      command.signal,
    );
    await this.owners
      .connections()
      .sendToCurrentRunner(envelope)
      .catch(() => undefined);
    const result = requireLocalSkillScan(await outcome);
    return {
      scanId: result.scan_id,
      computerId: result.runner_id,
      runtimeType: result.runtime_type,
      expiresAt: result.expires_at,
      items: result.items.map((item) => ({
        candidateRef: item.candidate_ref,
        ...(item.native_source
          ? {
              nativeSource: item.native_source,
              nativeEnabled: item.native_enabled,
            }
          : {}),
        name: item.name,
        description: item.description,
        packageSha256: item.package_sha256,
        fileCount: item.file_count,
        sizeBytes: item.size_bytes,
        normalizations: [...item.normalizations],
        riskFlags: [...item.risk_flags],
        importability: item.importability,
        ...(item.error_code ? { errorCode: item.error_code } : {}),
        ...(item.error_detail ? { errorDetail: item.error_detail } : {}),
        ...(item.manifest_excerpt
          ? { manifestExcerpt: item.manifest_excerpt }
          : {}),
      })),
    };
  }

  receiveLocalSkillOutcome(outcome: LocalSkillOutcome): void {
    const waiters = this.#localSkillWaiters.get(outcome.command_id);
    if (!waiters) return;
    this.#localSkillWaiters.delete(outcome.command_id);
    for (const waiter of waiters) waiter.resolve(outcome);
  }

  #waitForLocalSkillOutcome(
    commandId: string,
    connection: ConnectedRunner,
    expiresAt: string,
    signal?: AbortSignal,
  ): Promise<LocalSkillOutcome> {
    return new Promise<LocalSkillOutcome>((resolve, reject) => {
      const waiters = this.#localSkillWaiters.get(commandId) ?? new Set();
      const finish = (
        result:
          | { readonly outcome: LocalSkillOutcome }
          | { readonly error: unknown },
      ) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiters.delete(waiter);
        if (waiters.size === 0) this.#localSkillWaiters.delete(commandId);
        if ("outcome" in result) resolve(result.outcome);
        else reject(result.error);
      };
      const waiter = {
        connection,
        resolve: (outcome: LocalSkillOutcome) => finish({ outcome }),
        reject: (error: unknown) => finish({ error }),
      };
      const onAbort = () => finish({ error: signal?.reason });
      const timeoutMs = Math.min(
        2_147_483_647,
        Math.max(0, Date.parse(expiresAt) - Date.now()),
      );
      const timer = setTimeout(
        () =>
          finish({
            error: new LocalSkillOperationError(
              "LOCAL_SKILL_COMMAND_EXPIRED",
              "Local Skill command expired",
              false,
            ),
          }),
        timeoutMs,
      );
      timer.unref();
      waiters.add(waiter);
      this.#localSkillWaiters.set(commandId, waiters);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  // Only the non-secret target is retained for response matching. Credentials
  // and login codes belong to the outbound envelope alone.
  async #sendCommand<
    Outcome extends { kind: string },
    Target extends { action: string },
  >(
    waiters: Map<string, CommandWaiter<Outcome, Target>>,
    connection: ConnectedRunner,
    command: OwnerCommand,
    request: {
      readonly kind: Outcome["kind"];
      readonly target: Target;
      readonly fields: Readonly<Record<string, unknown>>;
      readonly timeoutMs: number;
      readonly timeoutError: () => Error;
    },
  ): Promise<Outcome> {
    const commandId = this.context.createId();
    const { signal, tenantId, ownerActorId } = command;
    const { target, timeoutMs, timeoutError } = request;
    const envelope = parseAgentToDaemonEnvelope({
      ...request.fields,
      ...target,
      type: "execute",
      kind: request.kind,
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: tenantId,
      owner_actor_id: ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: new Date(Date.now() + timeoutMs).toISOString(),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = new Promise<Outcome>((resolve, reject) => {
      timer = setTimeout(() => reject(timeoutError()), timeoutMs);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      waiters.set(commandId, {
        connection,
        tenantId,
        ownerActorId,
        target,
        resolve,
        reject,
      });
    });
    try {
      const [, result] = await Promise.all([
        this.owners.connections().sendToCurrentRunner(envelope),
        outcome,
      ]);
      return result;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      waiters.delete(commandId);
    }
  }

  #requireOwnerConnection(command: OwnerCommand): ConnectedRunner {
    command.signal?.throwIfAborted();
    const connection = this.owners
      .connections()
      .getConnection(command.computerId);
    if (!isServingConnection(connection)) {
      throw new LocalComputerOfflineError();
    }
    if (
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw new LocalComputerNotFoundError();
    }
    return connection;
  }

  #receiveCommand<
    Outcome extends LocalSkillCommandIdentity & {
      kind: string;
      action: string;
    },
    Target extends { action: string },
  >(
    waiters: Map<string, CommandWaiter<Outcome, Target>>,
    connection: ConnectedRunner,
    envelope: Outcome,
    matchesTarget?: (target: Target) => boolean,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        `Runner ${envelope.kind} outcome identity mismatch`,
      );
    }
    const waiter = waiters.get(envelope.command_id);
    if (!waiter) return;
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.target.action !== envelope.action ||
      (matchesTarget && !matchesTarget(waiter.target))
    ) {
      throw new RunnerGatewayProtocolError(
        `Runner ${envelope.kind} command identity mismatch`,
      );
    }
    waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  receiveBrowserOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityBrowserConnected | CapabilityBrowserFailed,
  ): void {
    this.#receiveCommand(this.#browserWaiters, connection, envelope);
  }

  receivePermissionOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityComputerPermissionSucceeded
      | CapabilityComputerPermissionFailed,
  ): void {
    this.#receiveCommand(this.#permissionWaiters, connection, envelope);
  }

  receiveModelSourceOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityModelSourceSucceeded | CapabilityModelSourceFailed,
  ): void {
    this.#receiveCommand(this.#modelSourceWaiters, connection, envelope);
  }

  receiveDownloadSourceOutcome(
    connection: ConnectedRunner,
    envelope:
      | CapabilityDownloadSourceSucceeded
      | CapabilityDownloadSourceFailed,
  ): void {
    this.#receiveCommand(this.#downloadSourceWaiters, connection, envelope);
  }

  receivePluginOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityPluginSucceeded | CapabilityPluginFailed,
  ): void {
    this.#receiveCommand(
      this.#localPluginWaiters,
      connection,
      envelope,
      (target) =>
        envelope.outcome === "failed" ||
        (target.plugin_id === envelope.plugin.id &&
          (target.fingerprint === undefined ||
            target.fingerprint === envelope.plugin.fingerprint)),
    );
  }

  receiveRuntimeSetupOutcome(
    connection: ConnectedRunner,
    envelope: CapabilityRuntimeSetupSucceeded | CapabilityRuntimeSetupFailed,
  ): void {
    this.#receiveCommand(
      this.#runtimeSetupWaiters,
      connection,
      envelope,
      (target) => target.runtime === envelope.runtime,
    );
  }
}

export const isLocalSkillOutcome = (
  envelope: DaemonToAgentEnvelope,
): envelope is LocalSkillOutcome =>
  envelope.type === "executed" && envelope.kind === "skills_scan";

// The Computer verifies a configure by connecting through the extension.
const BROWSER_CONNECTION_TIMEOUT_MS = 60_000;
// A prompt can hold the Computer briefly while macOS shows its dialog; the
// Computer itself gives Desktop 10 s per step.
const COMPUTER_PERMISSION_TIMEOUT_MS = 30_000;
const MODEL_SOURCE_STATUS_TIMEOUT_MS = 45_000;
const MODEL_SOURCE_APPLY_TIMEOUT_MS = 180_000;
const LOCAL_PLUGIN_TIMEOUT_MS = 45_000;
const RUNTIME_SETUP_TIMEOUT_MS = 35_000;

const requireLocalSkillScan = (
  outcome: LocalSkillOutcome,
): CapabilitySkillsScanned => {
  if (outcome.outcome === "failed") {
    throw new LocalSkillOperationError(
      outcome.error.code,
      outcome.error.message,
      outcome.error.retryable,
    );
  }
  return outcome;
};
