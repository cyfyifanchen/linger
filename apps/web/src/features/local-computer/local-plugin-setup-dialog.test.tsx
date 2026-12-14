import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubLocalComputerPlugin,
  TeamHubLocalComputerPage,
} from "@/features/teamhub/teamhub-types";

import { PluginSetupDialog } from "./local-plugin-setup-dialog";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

const dshHarness: TeamHubLocalComputerPlugin = {
  id: "dsh",
  name: "DeepSeek Harness",
  description: "DeepSeek official ACP 1.0 coding agent CLI",
  source: "builtin",
  enabled: true,
  installed: true,
  status: "authentication_required",
  version: "0.2.2",
  install_hint: "npm install -g @deepseek-ai/dsh",
  docs_url: "https://platform.deepseek.com/api_keys",
  allowed_env: [
    {
      key: "DEEPSEEK_API_KEY",
      label: "DeepSeek API key",
      secret: true,
      required: true,
      placeholder: "sk-...",
    },
    {
      key: "DEEPSEEK_BASE_URL",
      label: "Custom API base URL",
      secret: false,
      required: false,
      placeholder: "https://api.deepseek.com",
    },
  ],
  configured_env_keys: [],
  models: [],
};

function sampleComputer(
  plugins: TeamHubLocalComputerPlugin[] = [dshHarness],
): LocalComputer {
  return {
    active_operations: 0,
    local_plugins: plugins,
    computer_id: "mac-studio",
    daemon_version: "0.80.0",
    display_name: "Mac Studio",
    platform: "darwin",
    runtimes: [{ models: [], status: "ready", type: "codex" }],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PluginSetupDialog", () => {
  it("shows a CLI's local sign-in command only when needed", () => {
    const props = {
      computer: sampleComputer(),
      onSave: vi.fn(),
      onClose: vi.fn(),
    };
    const plugin: TeamHubLocalComputerPlugin = {
      id: "example",
      name: "Example",
      source: "local",
      enabled: true,
      installed: true,
      status: "authentication_required",
      install_hint: "example login",
      capabilities: ["connector"],
      allowed_env: [],
      configured_env_keys: [],
      models: [],
    };
    const view = render(<PluginSetupDialog {...props} plugin={plugin} />);
    expect(screen.getByText("example login")).toBeInTheDocument();
    expect(screen.queryByText("Subscription ↗")).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText(/relay credentials/)).toBeNull();
    view.rerender(
      <PluginSetupDialog {...props} plugin={{ ...plugin, status: "ready" }} />,
    );
    expect(screen.queryByText("example login")).toBeNull();
  });

  it("keeps the plan action outside the progress steps and separate from key acquisition", () => {
    const props = {
      computer: sampleComputer(),
      onSave: vi.fn(),
      onClose: vi.fn(),
    };
    const plugin = {
      ...dshHarness,
      subscription_url: "https://runtime.test/plan",
    };
    const view = render(<PluginSetupDialog {...props} plugin={plugin} />);
    const steps = screen.getAllByRole("listitem");
    expect(steps).toHaveLength(3);
    expect(steps[0]).toHaveTextContent("Install");
    expect(steps[1]).toHaveTextContent("Sign in");
    const subscription = screen.getByRole("link", { name: "Subscription ↗" });
    expect(subscription.closest(".ui-field")).toContainElement(
      screen.getByLabelText("DeepSeek API key"),
    );
    expect(subscription.parentElement).toContainElement(
      screen.getByRole("link", { name: "Get a key ↗" }),
    );
    expect(subscription).toHaveAttribute("target", "_blank");
    expect(screen.getByRole("list").querySelector("a,button")).toBeNull();
    expect(steps[1]).not.toContainElement(
      screen.getByRole("link", { name: "Get a key ↗" }),
    );
    expect(steps[2]).toHaveTextContent("Ready");
    expect(screen.queryByText(plugin.description!)).toBeNull();
    expect(
      screen.getByRole("link", { name: "Subscription ↗" }),
    ).toHaveAttribute("href", plugin.subscription_url);
    expect(screen.getByRole("link", { name: "Get a key ↗" })).toBeVisible();
    view.rerender(
      <PluginSetupDialog
        {...props}
        plugin={{ ...plugin, docs_url: undefined, allowed_env: [] }}
      />,
    );
    expect(
      screen.getByRole("link", { name: "Subscription ↗" }),
    ).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.queryByRole("link", { name: "Get a key ↗" })).toBeNull();
  });

  it("keeps all three runtime steps after sign-in with or without a subscription URL", () => {
    const plugin: TeamHubLocalComputerPlugin = {
      id: "sample-runtime",
      name: "Sample",
      source: "local",
      capabilities: ["runtime"],
      enabled: true,
      installed: true,
      status: "ready",
      allowed_env: [],
      configured_env_keys: [],
      models: [],
    };
    const props = {
      computer: sampleComputer([plugin]),
      onSave: vi.fn(),
      onClose: vi.fn(),
    };
    const view = render(<PluginSetupDialog {...props} plugin={plugin} />);
    const steps = screen.getByRole("list");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(steps).toHaveTextContent("Ready");
    expect(screen.getByRole("dialog")).toHaveAttribute("data-size", "lg");
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
    const plan = screen.getByRole("button", { name: "Subscription ↗" });
    expect(plan).toBeDisabled();
    expect(plan.closest("footer")).toBeVisible();
    expect(screen.queryByRole("link")).toBeNull();
    view.rerender(
      <PluginSetupDialog
        {...props}
        plugin={{ ...plugin, subscription_url: "https://sample.test/plans" }}
      />,
    );
    expect(screen.getByRole("list")).toBe(steps);
    expect(
      screen.getByRole("link", { name: "Subscription ↗" }),
    ).toHaveAttribute("href", "https://sample.test/plans");
    expect(props.onSave).not.toHaveBeenCalled();
  });

  it("enables an installed runtime with a saved key only on explicit save", async () => {
    const plugin: TeamHubLocalComputerPlugin = {
      ...dshHarness,
      enabled: false,
      status: "not_installed",
      configured_env_keys: ["DEEPSEEK_API_KEY"],
      fingerprint: "reviewed",
    };
    const onSave = vi.fn().mockResolvedValue({
      plugin: { ...plugin, status: "ready", enabled: true },
    });
    const onClose = vi.fn();
    render(
      <PluginSetupDialog
        computer={sampleComputer([plugin])}
        plugin={plugin}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByLabelText("DeepSeek API key")).toHaveValue("");
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save & enable" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({
      enabled: true,
      fingerprint: "reviewed",
    });
  });

  it("sends data-only env keys and advanced options for the Computer owner", async () => {
    const secret = "sk-deepseek-secret-token";
    const onConfigurePlugin = vi.fn(async () => ({
      computer_id: "mac-studio",
      viewer_is_owner: true,
      online: true,
      plugin: {
        ...dshHarness,
        status: "ready" as const,
        configured_env_keys: ["DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"],
        models: [
          {
            id: "dsh/deepseek-flash",
            label: "DeepSeek Harness - DeepSeek Flash",
            is_default: true,
          },
        ],
      },
    }));

    render(
      <PluginSetupDialog
        computer={sampleComputer()}
        plugin={dshHarness}
        onSave={onConfigurePlugin}
        onClose={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "Sign in to DeepSeek Harness" }),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Get a key ↗" })).toHaveAttribute(
      "href",
      "https://platform.deepseek.com/api_keys",
    );

    const keyInput = screen.getByLabelText("DeepSeek API key");
    expect(keyInput).toHaveAttribute("type", "password");
    fireEvent.change(keyInput, { target: { value: `  ${secret}  ` } });

    fireEvent.click(screen.getByRole("button", { name: "Show value" }));
    expect(keyInput).toHaveAttribute("type", "text");

    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    fireEvent.change(screen.getByLabelText("Custom API base URL"), {
      target: { value: "https://proxy.example.com/v1" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save & enable" }));

    await waitFor(() => {
      expect(onConfigurePlugin).toHaveBeenCalledWith({
        enabled: true,
        env: {
          DEEPSEEK_API_KEY: secret,
          DEEPSEEK_BASE_URL: "https://proxy.example.com/v1",
        },
      });
    });
  });

  it("keeps local setup blocked without sending secrets when execution is off", () => {
    const save = vi.fn();
    const plugin = { ...dshHarness, source: "local" as const, enabled: false };
    render(
      <PluginSetupDialog
        computer={{
          ...sampleComputer([plugin]),
          allow_unverified_plugins: false,
        }}
        plugin={plugin}
        onClose={vi.fn()}
        onSave={save}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Allow unverified local plugins/,
    );
    const button = screen.getByRole("button", { name: "Save & enable" });
    expect(button).toBeDisabled();
    fireEvent.submit(button.closest("form") ?? document.querySelector("form")!);
    expect(save).not.toHaveBeenCalled();
  });

  it("names a missing field and lets an owner revoke an expired grant", async () => {
    const save = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "LOCAL_PLUGIN_AUTH_FAILED",
          message: "auth failed",
          status: 502,
        }),
      )
      .mockResolvedValueOnce({ plugin: { ...dshHarness, enabled: false } });
    const close = vi.fn();
    render(
      <PluginSetupDialog
        computer={sampleComputer()}
        plugin={dshHarness}
        onSave={save}
        onClose={close}
      />,
    );
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save & enable" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "DeepSeek API key is required.",
    );
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Disable" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(save).toHaveBeenLastCalledWith({ enabled: false });
  });

  it("checks existing access without resending saved keys", async () => {
    const plugin: TeamHubLocalComputerPlugin = {
      ...dshHarness,
      status: "ready",
      configured_env_keys: ["DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"],
    };
    const onSave = vi.fn().mockResolvedValue({ plugin });
    const onClose = vi.fn();
    render(
      <PluginSetupDialog
        computer={sampleComputer([plugin])}
        plugin={plugin}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({ enabled: true });
  });

  it("edits one saved field without exposing or resending other values", async () => {
    const plugin: TeamHubLocalComputerPlugin = {
      ...dshHarness,
      status: "ready",
      configured_env_keys: ["DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"],
    };
    const onSave = vi.fn().mockResolvedValue({ plugin });
    const onClose = vi.fn();
    render(
      <PluginSetupDialog
        computer={sampleComputer([plugin])}
        plugin={plugin}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    const field = screen.getByLabelText("DeepSeek API key");
    expect(field).toHaveValue("");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveAttribute("placeholder", "••••••••••••");
    fireEvent.change(field, { target: { value: "draft" } });
    expect(
      screen.queryByRole("button", { name: "Remove DeepSeek API key" }),
    ).toBeNull();
    fireEvent.change(field, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Check again" })).toBeEnabled();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "  replacement  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save & check" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({
      enabled: true,
      env: { DEEPSEEK_API_KEY: "replacement" },
    });
  });

  it("can remove just an optional setting without enabling a disabled plugin", async () => {
    const plugin: TeamHubLocalComputerPlugin = {
      ...dshHarness,
      enabled: false,
      fingerprint: "reviewed",
      configured_env_keys: ["DEEPSEEK_BASE_URL"],
    };
    const onSave = vi.fn().mockResolvedValue({ plugin });
    render(
      <PluginSetupDialog
        computer={sampleComputer([plugin])}
        plugin={plugin}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Advanced options" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Custom API base URL" }),
    );
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
    expect(onSave).toHaveBeenCalledWith({
      enabled: false,
      fingerprint: "reviewed",
      clear_env_keys: ["DEEPSEEK_BASE_URL"],
    });
  });

  it("masks saved keys, supports clearing them, and reports rejected credentials", async () => {
    const configuredHarness: TeamHubLocalComputerPlugin = {
      ...dshHarness,
      status: "ready",
      configured_env_keys: ["DEEPSEEK_API_KEY"],
      models: [
        {
          id: "dsh/deepseek-flash",
          label: "DeepSeek Harness - DeepSeek Flash",
          is_default: true,
        },
      ],
    };

    const onConfigurePlugin = vi.fn(async () => {
      throw new TeamHubError({
        code: "LOCAL_PLUGIN_AUTH_FAILED",
        message: "auth failed",
        status: 502,
      });
    });

    render(
      <PluginSetupDialog
        computer={sampleComputer()}
        plugin={configuredHarness}
        onSave={onConfigurePlugin}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByLabelText("DeepSeek API key")).toHaveValue("");
    const steps = screen.getByRole("list");
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save & check" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Subscription ↗" }),
    ).toBeDisabled();
    const remove = () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Remove DeepSeek API key" }),
      );
    remove();
    expect(
      screen.getByRole("dialog", { name: "Remove DeepSeek API key?" }),
    ).toBeVisible();
    expect(onConfigurePlugin).not.toHaveBeenCalled();
    expect(screen.getByRole("list")).toBe(steps);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("button", { name: "Remove & disable" }),
    ).toBeNull();
    expect(onConfigurePlugin).not.toHaveBeenCalled();
    remove();
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove & disable" }));

    await waitFor(() => {
      expect(onConfigurePlugin).toHaveBeenCalledWith({
        enabled: false,
        clear_env_keys: ["DEEPSEEK_API_KEY"],
      });
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The plugin rejected these credentials.",
    );
  });
});
