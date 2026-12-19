import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";

import { Button } from "@/components/ui/button";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { ChromeBrandIcon } from "../computer-app-brand-icon";
import { computersMessages } from "../computers.messages";
import { ComputerRow, RowMark, StatusDot } from "../computer-row";
import { browserConnectionQueryOptions } from "./browser-connection-api";
import {
  browserConnectionErrorMessage,
  browserConnectionStateCopy,
} from "./browser-connection-copy";
import type { TeamHubBrowserConnectionStatus } from "@/features/teamhub/teamhub-types";

const BrowserConnectionDialog = lazy(() =>
  import("./browser-connection-dialog").then((module) => ({
    default: module.BrowserConnectionDialog,
  })),
);

/** One Local Computer's browser: the System row that connects Chrome. */
export function ComputerBrowserConnection({
  computerId,
  online,
  tenantId,
}: {
  computerId: string;
  online: boolean;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [open, setOpen] = useState(false);
  const status = useQuery({
    ...browserConnectionQueryOptions(client, tenantId, computerId),
    enabled: online,
  });
  const state = status.data?.state;
  const connected = state === "connected";
  const dialog = open ? (
    <Suspense fallback={null}>
      <BrowserConnectionDialog
        computerId={computerId}
        onClose={() => setOpen(false)}
        tenantId={tenantId}
      />
    </Suspense>
  ) : null;

  const hideRow = state === "unsupported";
  if (hideRow && !dialog) return null;
  const copy = status.data
    ? browserConnectionStateCopy(status.data.state, t)
    : null;
  const explanation = !online
    ? t(computersMessages.browserUnavailableOffline)
    : status.data
      ? browserExplanation(status.data.state, t)
      : status.isError
        ? browserConnectionErrorMessage(status.error, t)
        : t(computersMessages.checkingBrowserStatus);

  return (
    <>
      {hideRow ? null : (
        <ComputerRow
          action={
            online && !status.isPending ? (
              <Button
                onClick={() => setOpen(true)}
                size="compact"
                tone={connected ? "ghost" : "subtle"}
              >
                {connected
                  ? t(computersMessages.manage)
                  : t(computersMessages.connect)}
              </Button>
            ) : null
          }
          dimmed={!online}
          mark={
            <RowMark>
              <ChromeBrandIcon active={online} size={20} />
            </RowMark>
          }
          subtitle={explanation}
          title={
            <span className="flex items-center gap-2">
              Chrome
              {online && copy ? (
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  {/* Not connecting is a valid choice, so it never reads as a problem. */}
                  <StatusDot
                    tone={
                      status.data?.state === "not_connected"
                        ? "neutral"
                        : copy.tone
                    }
                  />
                  {copy.short}
                </span>
              ) : null}
            </span>
          }
        />
      )}
      {dialog}
    </>
  );
}

/**
 * The second line of the Chrome row. Browser tools work without a connection;
 * connecting only decides whose Chrome, and so whose sign-ins, they use.
 */
function browserExplanation(
  state: TeamHubBrowserConnectionStatus["state"],
  t: Translate,
) {
  switch (state) {
    case "connected":
      return t(computersMessages.agentsUseSignIns);
    case "isolated":
      return t(computersMessages.agentsBrowseWithoutSignIns);
    case "not_connected":
      return t(computersMessages.agentsAskBeforeBrowsing);
    default:
      return browserConnectionStateCopy(state, t).label;
  }
}
