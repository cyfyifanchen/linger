import { createContext } from "react";

import type { LocalModelsView } from "./local-models-queries";

export const EngineAutoUpdateContext = createContext(false);

/** Returns true when an available snapshot reports automatic engine maintenance is active. */
export function isEngineAutoUpdateEnabled(view: LocalModelsView): boolean {
  return view.available && view.engine_auto_update_enabled === true;
}
