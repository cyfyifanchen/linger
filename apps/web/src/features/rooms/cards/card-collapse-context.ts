import { createContext, useContext } from "react";

const CardCollapseContext = createContext<(() => void) | undefined>(undefined);

export const CardCollapseProvider = CardCollapseContext.Provider;

export function useCardCollapse() {
  return useContext(CardCollapseContext);
}
