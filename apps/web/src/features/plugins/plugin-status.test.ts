import { describe, expect, it } from "vitest";

import type { TeamHubPluginConnector } from "@/features/teamhub/teamhub-types";

import {
  canDisconnect,
  connectorAction,
  connectorState,
} from "./plugin-status";

const plugin = { enabled: true, status: "ready" as const, allowed_env: [] };
const connector: TeamHubPluginConnector = {
  id: "docs",
  name: "Docs",
  transport: "http",
  status: "ready",
  tool_names: ["read"],
  authorization: "ready",
};

describe("connectorState", () => {
  it.each([
    ["ready", "ready", "connected"],
    ["ready", undefined, "discovered"],
    ["discovered", undefined, "discovered"],
    ["ready", "pending", "pending"],
    ["ready", "failed", "failed"],
    ["ready", "partial", "partial"],
    ["ready", "unverified", "unverified"],
    ["authentication_required", "required", "required"],
    ["authentication_required", "expired", "expired"],
    ["error", "ready", "unavailable"],
    ["unknown", "ready", "unavailable"],
  ] as const)("projects %s with %s as %s", (status, authorization, state) => {
    expect(
      connectorState(true, plugin, { ...connector, status, authorization }),
    ).toBe(state);
  });

  it("keeps an unsuccessful replacement separate from the working login", () => {
    const attempt = { ...connector, authorization_attempt: "failed" as const };
    expect(connectorState(true, plugin, attempt)).toBe("retained");
    expect(connectorState(true, plugin, { ...attempt, tool_names: [] })).toBe(
      "failed",
    );
    expect(
      connectorState(true, plugin, {
        ...attempt,
        authorization_attempt: "pending",
      }),
    ).toBe("pending");
    expect(connectorAction("retained", "http")).toBeDefined();
  });

  it("uses local grant presence even if the server no longer authenticates or responds", () => {
    expect(canDisconnect(connector)).toBe(true);
    expect(canDisconnect({ ...connector, has_saved_grant: false })).toBe(false);
    expect(
      canDisconnect({
        ...connector,
        authorization: "expired",
        has_saved_grant: true,
      }),
    ).toBe(true);
    expect(
      canDisconnect({
        ...connector,
        status: "error",
        authorization: undefined,
        has_saved_grant: true,
      }),
    ).toBe(true);
    expect(canDisconnect({ ...connector, transport: "stdio" })).toBe(false);
    expect(
      connectorState(true, plugin, {
        ...connector,
        authorization_attempt: "failed",
        authorization: "expired",
      }),
    ).toBe("expired");
  });

  it("never promotes an empty listing or a stale login to a connection", () => {
    expect(connectorState(true, plugin, { ...connector, tool_names: [] })).toBe(
      "unavailable",
    );
    expect(connectorState(false, plugin, connector)).toBe("offline");
    expect(
      connectorState(
        true,
        { ...plugin, enabled: false, status: "not_installed" },
        connector,
      ),
    ).toBe("disabled");
    expect(
      connectorState(true, { ...plugin, status: "error" }, connector),
    ).toBe("connected");
    expect(connectorAction("discovered", "http")).toBeUndefined();
    expect(connectorAction("offline", "http")).toBeUndefined();
  });
});
