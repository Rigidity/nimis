import type { IncognitoInfo } from "@shared/incognito";
import { PROVIDERS, providerOfModel } from "@shared/providers";
import type { InlineUpload, Settings } from "@shared/types";
import type { prepareIncognitoRuntime } from "./incognitoRuntime";

type Open = Awaited<ReturnType<typeof prepareIncognitoRuntime>>;

/** One window owns the runtime capability. Only main supplies the owner ID.
 * Reserve it before allocation so an exit during startup also tears down the session.
 */
export function incognitoSession(runtime: Promise<Open>, settings: () => Pick<Settings, "defaultModel" | "providers">) {
  const ready = runtime.catch(() => null);
  let active: { id: number; model: string; session: ReturnType<Open>; available: boolean; retired: boolean; closing?: Promise<void> } | undefined;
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
      active = { id, session, model, available: false, retired: false };
      try {
        await session;
        if (active?.session !== session || active.retired) return null;
        active.available = true;
        return { provider, model };
      } catch {
        await close(id);
        return null;
      }
    },
    async send(id: number, text: string, images: InlineUpload[]): Promise<string | null> {
      const owner = active;
      if (!owner || owner.id !== id || !owner.available || stopped) return null;
      owner.available = false;
      try {
        const session = await owner.session;
        const current = settings();
        if (owner.retired || current.defaultModel !== owner.model || !current.providers.includes(providerOfModel(owner.model))) throw new Error();
        const answer = await session.send(text, images);
        if (owner.retired) return null;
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
