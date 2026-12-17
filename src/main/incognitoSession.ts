import { ASSISTANT_INSTRUCTIONS } from "@shared/assistantPreset";
import { isOrdinary } from "@shared/privacy";
import type { Store } from "./db";
import type { IncognitoInfo } from "@shared/incognito";
import { PROVIDERS, providerOfModel } from "@shared/providers";
import type { InlineUpload, Settings } from "@shared/types";
import type { prepareIncognitoRuntime } from "./incognitoRuntime";

type Open = Awaited<ReturnType<typeof prepareIncognitoRuntime>>;

type Choice = { assistantId: string; primary: string; name: string };
type Directory = Pick<Store, "listProjects" | "getAssistantThread" | "assistantInstructions">;

function choice(store: Directory, assistantId: string): Choice | undefined {
  const thread = store.getAssistantThread(assistantId);
  if (!thread?.assistant || thread.assistantId !== assistantId || !isOrdinary(thread) || thread.assistantDisabled) return;
  return { assistantId, primary: thread.id, name: thread.title };
}

/** One window owns the runtime capability. Only main supplies the owner ID.
 * Reserve it before allocation so an exit during startup also tears down the session.
 */
export function incognitoSession(runtime: Promise<Open>, settings: () => Pick<Settings, "defaultModel" | "providers">, store: Directory) {
  const ready = runtime.catch(() => null);
  let active: {
    id: number;
    model: string;
    session: ReturnType<Open>;
    choices: Choice[];
    selected?: Choice | null;
    available: boolean;
    retired: boolean;
    closing?: Promise<void>;
  } | undefined;
  let stopped = false;

  function close(id: number) {
    const owner = active;
    if (!owner || owner.id !== id) return Promise.resolve();
    owner.retired = true;
    owner.available = false;
    return owner.closing ??= owner.session.then(session => session.close(), () => {}).then(() => {
      active = undefined;
    }).catch(() => {
      // Keep the slot blocked until a later close or shutdown succeeds.
      owner.closing = undefined;
      throw new Error("Incognito cleanup failed.");
    });
  }

  return {
    active: () => active !== undefined,
    async start(id: number): Promise<IncognitoInfo | null> {
      if (stopped || active) return null;
      const { defaultModel: model, providers } = settings();
      const provider = providerOfModel(model);
      // Never guess the provider of an unrecognized custom model.
      if (!providers.includes(provider) || !PROVIDERS[provider].models.some(choice => choice.value === model)) return null;
      const session = ready.then(open => {
        if (!open || active?.closing) throw new Error("Incognito unavailable.");
        return open({ provider, model });
      });
      active = { id, session, model, choices: [], available: false, retired: false };
      try {
        await session;
        if (active?.session !== session || active.retired) return null;
        // Keep primary IDs backend-only. Never read a home directory or assistant transcript.
        for (const project of store.listProjects()) {
          if (!project.assistant || !project.id) continue;
          const option = choice(store, project.id);
          if (option) active.choices.push(option);
        }
        active.available = true;
        const choices = active.choices;
        const assistants = choices.map(({ assistantId, name }) => ({
          assistantId,
          name: choices.some(other => other.name === name && other.assistantId !== assistantId)
            ? name + " (" + assistantId.slice(0, 8) + ")" : name,
        }));
        return { provider, model, assistants };
      } catch {
        await close(id);
        return null;
      }
    },
    async send(id: number, text: string, images: InlineUpload[], assistantId?: string): Promise<string | null> {
      const owner = active;
      if (!owner || owner.id !== id || !owner.available || stopped) return null;
      owner.available = false;
      try {
        const session = await owner.session;
        const current = settings();
        if (owner.retired || current.defaultModel !== owner.model || !current.providers.includes(providerOfModel(owner.model))) throw new Error();
        // The first turn pins either no instructions or the exact advertised home and primary.
        const first = owner.selected === undefined;
        if (first) owner.selected = owner.choices.find(option => option.assistantId === assistantId) ?? null;
        const selected = owner.selected;
        if (selected?.assistantId !== assistantId) throw new Error();
        const valid = () => !selected || choice(store, selected.assistantId)?.primary === selected.primary;
        if (!valid()) throw new Error();
        const instructions = first && selected ? store.assistantInstructions(selected.assistantId) ?? ASSISTANT_INSTRUCTIONS : undefined;
        if (instructions !== undefined && typeof instructions !== "string") throw new Error();
        const answer = await session.send(text, images, instructions);
        if (owner.retired) return null;
        if (!valid()) throw new Error();
        owner.available = true;
        return answer;
      } catch {
        await close(id);
        return null;
      }
    },
    close,
    async shutdown() {
      stopped = true;
      if (active) await close(active.id);
      else await ready; // A quit immediately after restart must wait for the orphan sweep.
    },
  };
}
