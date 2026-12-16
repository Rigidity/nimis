import { createContext, useContext } from "react";
import type { NimisApi } from "@shared/types";
type Methods = { getEvents: (id: string, seq?: number) => ReturnType<NimisApi["getEvents"]> } & Pick<
  NimisApi,
  "resolveApproval" | "answerQuestion" | "respondDecision" | "shipDecision"
>;
export const Owner = createContext<{ device: string; trustId: string } | undefined>(undefined);
export function useDecisionOwner(): Methods {
  const owner = useContext(Owner);
  if (!owner)
    return {
      getEvents: (id) => window.nimis.getEvents(id),
      resolveApproval: (...args) => window.nimis.resolveApproval(...args),
      answerQuestion: (...args) => window.nimis.answerQuestion(...args),
      respondDecision: (...args) => window.nimis.respondDecision(...args),
      shipDecision: (...args) => window.nimis.shipDecision(...args),
    };
  const respond = async (method: keyof Methods, args: unknown[]) => window.nimis.desktop({ op: "human", ...owner, method, args });
  return {
    getEvents: async (id, seq) => (await respond("getEvents", [id, seq])).events!,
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
