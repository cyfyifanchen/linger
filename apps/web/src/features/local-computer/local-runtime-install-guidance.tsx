import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import { RichMessage, useT } from "@/i18n/use-translation";

import type { ComputerPlatform } from "./computer-platform";
import { appNames } from "./computer-readiness";
import { computerSetupMessages } from "./computer-setup.messages";
import { installCommand, updateCommand } from "./local-runtime-commands";

export function LocalRuntimeInstallGuidance({
  action = "install",
  acpAppName,
  acpInstallCommand,
  runtimeTypes,
  platform,
  computerName,
}: {
  action?: "install" | "update";
  acpAppName?: string;
  acpInstallCommand?: string;
  runtimeTypes: readonly TeamHubLocalRuntimeType[];
  platform?: ComputerPlatform;
  computerName: string;
}) {
  const t = useT();
  if (runtimeTypes.length === 0) return null;
  const command = action === "update" ? updateCommand : installCommand;
  const commands = runtimeTypes.flatMap((runtimeType) => {
    const cmd =
      runtimeType === "acp"
        ? acpInstallCommand
        : command(runtimeType, platform);
    if (!cmd) return [];
    const app =
      runtimeType === "acp" && acpAppName ? acpAppName : appNames[runtimeType];
    return [{ runtimeType, app, command: cmd }];
  });
  const prompt =
    action === "update"
      ? platform === "win32"
        ? computerSetupMessages.updateRuntimePowerShell
        : computerSetupMessages.updateRuntime
      : platform === "win32"
        ? computerSetupMessages.installRuntimePowerShell
        : computerSetupMessages.installRuntime;
  return (
    <div className="text-xs text-muted-foreground">
      {commands.length < runtimeTypes.length ? (
        <p>{t(computerSetupMessages.manageRuntimePlugin)}</p>
      ) : null}
      {commands.length ? <p>{t(prompt, { computer: computerName })}</p> : null}
      <ul className="mt-2 flex flex-col gap-1">
        {commands.map(({ runtimeType, ...values }) => (
          <li key={runtimeType}>
            <RichMessage
              message={computerSetupMessages.runtimeCommand}
              tags={{
                code: (text) => (
                  <code className="select-all font-mono text-foreground">
                    {text}
                  </code>
                ),
              }}
              values={values}
            />
          </li>
        ))}
      </ul>
      {action === "install" &&
      runtimeTypes.some((runtimeType) => runtimeType === "codex") ? (
        <p className="mt-2">{t(computerSetupMessages.npmNeedsNode)}</p>
      ) : null}
    </div>
  );
}
