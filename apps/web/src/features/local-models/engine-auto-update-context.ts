import { createContext } from "react";

import type { LocalModelsView } from "./local-models-queries";

export interface LocalModelsViewWithEngineAutoUpdate extends LocalModelsView {
  engine_auto_update_enabled?: boolean;
}

export const EngineAutoUpdateContext = createContext(false);

/** Returns true only when an online, available snapshot opts into automatic engine updates. */
export function isEngineAutoUpdateEnabled(
  view: LocalModelsViewWithEngineAutoUpdate,
  offline = false,
): boolean {
  return (
    !offline &&
    view.available &&
    view.computer.status !== "offline" &&
    view.engine_auto_update_enabled === true
  );
}
