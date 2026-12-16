import { createContext, useContext } from "react";
import type { NimisApi } from "@shared/types";
type Methods = Pick<NimisApi, "getEvents" | "resolveApproval" | "answerQuestion" | "respondDecision" | "shipDecision">;
export const Owner = createContext<string | undefined>(undefined);
export function useDecisionOwner(): Methods {
  const device = useContext(Owner);
  if (!device) return window.nimis;
  const respond = async (method: keyof Methods, args: unknown[]) => window.nimis.desktop({ op: "human", device, method, args });
  return {
    getEvents: async (id) => (await respond("getEvents", [id])).events!,
    resolveApproval: async (...args) => {
      await respond("resolveApproval", args);
    },
    answerQuestion: async (...args) => {
      await respond("answerQuestion", args);
    },
    respondDecision: async (...args) => {
      await respond("respondDecision", args);
    },
    shipDecision: async (...args) => {
      await respond("shipDecision", args);
    },
  };
}
