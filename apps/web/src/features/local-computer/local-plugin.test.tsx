import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import type { TeamHubLocalComputerPlugin } from "@/features/teamhub/teamhub-types";
import {
  pluginChoice,
  pluginRuntimeSelection,
  splitPluginModelId,
} from "./local-plugin";
import { LocalRuntimeInstallGuidance } from "./local-runtime-install-guidance";

const runtime: TeamHubLocalComputerPlugin = {
  id: "sample",
  name: "Sample",
  source: "local",
  enabled: true,
  installed: true,
  status: "ready",
  capabilities: ["runtime"],
  allowed_env: [],
  configured_env_keys: [],
  models: [],
};

it("keeps provider routes opaque and filters each harness by its full ID", () => {
  const other = { ...runtime, id: "sample-2" };
  const models = [
    { id: "sample/host/model" },
    { id: 'sample-2/["host","model"]' },
  ];
  const selection = pluginRuntimeSelection({
    computer: {
      local_plugins: [
        runtime,
        other,
        { ...runtime, id: "off", enabled: false },
        { ...runtime, id: "docs", capabilities: ["skill"] },
      ],
    },
    runtimeType: "acp",
    pluginId: other.id,
    modelId: models[0]!.id,
    models,
  });
  expect(selection.enabledPlugins).toEqual([runtime, other]);
  expect(selection.modelOptions).toEqual([models[1]]);
  expect(selection.pluginForChoice(pluginChoice(other))).toBe(other);
  expect(selection.matchesModel("sample/host/model")).toBe(false);
  expect(splitPluginModelId("sample/host/model")?.rawModel).toBe("host/model");
  expect(splitPluginModelId(models[1]!.id)?.rawModel).toBe('["host","model"]');
});

it("uses only the selected plugin's install hint and keeps built-in commands separate", () => {
  const props = {
    computerName: "Test",
    runtimeTypes: ["acp", "codex"] as const,
    acpAppName: "Sample",
  };
  const view = render(<LocalRuntimeInstallGuidance {...props} />);
  expect(
    screen.getByText("Manage this runtime in Settings › Plugins."),
  ).toBeVisible();
  expect(
    [...view.container.querySelectorAll("code")].map((el) => el.textContent),
  ).toEqual(["npm install -g @openai/codex"]);
  view.rerender(
    <LocalRuntimeInstallGuidance
      {...props}
      acpInstallCommand="sample-install"
    />,
  );
  expect(screen.getByText("sample-install")).toBeVisible();
  expect(screen.queryByText(/Settings › Plugins/)).toBeNull();
});
