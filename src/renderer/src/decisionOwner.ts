import { createContext, useContext } from "react";
import type { NimisApi } from "@shared/types";
import { errorText } from "./errors";
import { linkedComputerName } from "./pairedApi";

export function useDecisionComputer() {
  const owner = useContext(Owner);
  return owner && linkedComputerName(owner.trustId);
}

type Methods = {
  reviewWorkerRole?: (id: string) => Promise<import("@shared/desktop").RoleReviewData>;
  getEvents: (id: string, seq?: number) => ReturnType<NimisApi["getEvents"]>;
} & Pick<
  NimisApi,
  "resolveApproval" | "answerQuestion" | "reviewAssistantSettings" | "approveAssistantSettings" | "cancelAssistantSettings" | "approveWorkerRole"
>;
/** The linked computer whose thread this is. `disabled`: nothing can be decided from here. `held`: not now, but answers can be written meanwhile. */
export const Owner = createContext<{ device: string; trustId: string; grant?: string; disabled?: boolean; held?: boolean } | undefined>(undefined);
/** Whether nothing can be done to the thread now, for the parts of its page that aren't given `locked`. */
export function useLocked(): boolean {
  const owner = useContext(Owner);
  return !!owner?.disabled || !!owner?.held;
}
export function useDecisionOwner(): Methods {
  const owner = useContext(Owner);
  if (!owner)
    return {
      reviewAssistantSettings: (...args) => window.nimis.reviewAssistantSettings(...args),
      cancelAssistantSettings: (...args) => window.nimis.cancelAssistantSettings(...args),
      approveAssistantSettings: (...args) => window.nimis.approveAssistantSettings(...args),
      approveWorkerRole: (...args) => window.nimis.approveWorkerRole(...args),
      getEvents: (id) => window.nimis.getEvents(id),
      resolveApproval: (...args) => window.nimis.resolveApproval(...args),
      answerQuestion: (...args) => window.nimis.answerQuestion(...args),
    };
  const respond = async (method: keyof Methods, args: unknown[]) => {
    const { disabled, held, ...target } = owner;
    if (disabled || held) throw new Error("Paired decisions are disabled.");
    try {
      return await window.nimis.desktop({ op: "human", ...target, method, args });
    } catch (error) {
      if (errorText(error).endsWith("Unsupported decision.")) {
        throw new Error("Update the linked computer or review this request on that computer.");
      }
      throw error;
    }
  };
  return {
    reviewWorkerRole: async id => (await respond("reviewWorkerRole", [id])).roleReview!,
    reviewAssistantSettings: async id => (await respond("reviewAssistantSettings", [id])).assistantReview!,
    cancelAssistantSettings: async id => { await respond("cancelAssistantSettings", [id]); },
    approveAssistantSettings: async (...args) => { await respond("approveAssistantSettings", args); },
    approveWorkerRole: async (...args) => { await respond("approveWorkerRole", args); },
    getEvents: async (id, seq) => (await respond("getEvents", [id, seq])).events!,
    resolveApproval: async (...args) => {
      await respond("resolveApproval", args);
    },
    answerQuestion: async (...args) => {
      await respond("answerQuestion", args);
    },
  };
}
