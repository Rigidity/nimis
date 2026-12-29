import { Copy, MoreHorizontal, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ACCOUNT_LABEL_MAX, type AccountCheck, type AccountKey, automaticChoices, isExisting, problemOf, type ProviderAccount, usable } from "@shared/accounts";
import { agentName, type ProviderId, providerLabel } from "@shared/providers";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { copyText } from "./copyText";
import { errorText, showError } from "./errors";
import { useReturnFocus } from "./returnFocus";

/**
 * A provider's accounts, under its row in Settings: which there are, which ones Automatic may use, and
 * signing in to another. The user signs in with the provider's own command in their terminal. Nimis only
 * asks the provider who that is. On a phone (`remote`) it's only to read. With the provider unticked (`!on`),
 * its accounts are still there to change, as its threads go on. `stopped`: whether the user's own usage
 * limit has stopped an account.
 */
export function ProviderAccounts({ provider, accounts, stopped, on, remote }: { provider: ProviderId; accounts: ProviderAccount[]; stopped: (account: AccountKey) => boolean; on: boolean; remote: boolean }) {
  const [naming, setNaming] = useState<{ account?: ProviderAccount } | null>(null);
  const [removing, setRemoving] = useState<ProviderAccount | null>(null);
  /** The account whose sign-in steps are open. */
  const [signingIn, setSigningIn] = useState<string | null>(null);
  /** The menu that's closing has opened the sign-in steps, which take the focus. */
  const toSteps = useRef(false);
  // With an account off, the way to turn it on again has to be there.
  const listed = accounts.length > 1 || accounts.some((a) => a.off);
  const root = useRef<HTMLDivElement>(null);
  /** Back to the account's menu, or to the button that adds one, once what was open there is gone. */
  const focus = (key = "add") => setTimeout(() => root.current?.querySelector<HTMLElement>(`[data-focus="${key}"]`)?.focus(), 0);
  const update = (account: ProviderAccount, patch: Parameters<typeof window.nimis.updateAccount>[1]) => void window.nimis.updateAccount(account.key, patch).catch(showError);
  const save = async (label: string) => {
    if (naming?.account) {
      await window.nimis.updateAccount(naming.account.key, { label });
      focus(naming.account.key);
    } else setSigningIn(await window.nimis.addAccount(provider, label));
    setNaming(null);
  };
  const cancelNaming = () => {
    focus(naming?.account?.key);
    setNaming(null);
  };
  if ((remote || !on) && !listed) return null;
  return (
    <div ref={root} className="border-t border-dashed px-4.5 py-3 text-xs">
      {listed && (
        <>
          <p className="mb-2 text-muted-foreground">
            Tick <strong className="font-medium text-foreground">Automatic</strong> on accounts that may do the same work. New threads, schedules and workers go to the ticked one with the fewest threads working, and stay on it.
            {" "}If you picked a thread's account, or it isn't ticked, that thread's workers stay on it.
            {!automaticChoices(accounts).length && (accounts.some(usable) ? ` None is ${accounts.some((a) => a.automatic) ? "ready" : "ticked"} now, so pick an account when you start a thread. Schedules on Automatic don't run.`
              : " None can be used now. Turn one on or check its sign-in.")}
          </p>
          <ul className="flex flex-col divide-y">
            {accounts.map((account) => {
              const problem = problemOf(account, stopped(account.key));
              return <li key={account.key} className="py-2">
                {naming?.account?.key === account.key ? <NameForm label={account.label} onSave={save} onCancel={cancelNaming} /> : (
                  <div className="flex items-center gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">{account.label}</div>
                      <div className={problem ? "text-warning" : "text-muted-foreground"}>{problem ?? readyText(account)}</div>
                    </div>
                    {account.checked ? (
                      <label className="flex shrink-0 items-center gap-1.5">
                        <Checkbox checked={account.automatic} disabled={remote} aria-label={`Automatic may use ${account.label}`} onCheckedChange={(v) => update(account, { automatic: v === true })} />
                        Automatic
                      </label>
                    ) : !remote && signingIn !== account.key && (
                      <Button variant="outline" size="sm" aria-label={`Sign in to ${account.label}`} onClick={() => setSigningIn(account.key)}>Sign in</Button>
                    )}
                    {!remote && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-sm" data-focus={account.key} aria-label={`More for ${account.label}`}><MoreHorizontal /></Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" onCloseAutoFocus={(e) => {
                          if (!toSteps.current) return;
                          toSteps.current = false;
                          e.preventDefault();
                          focus("sign-in");
                        }}>
                          <DropdownMenuItem onSelect={() => setNaming({ account })}>Rename</DropdownMenuItem>
                          {!isExisting(account.key) && <DropdownMenuItem onSelect={() => {
                            toSteps.current = true;
                            setSigningIn(account.key);
                          }}>{account.checked || account.lost ? "Check sign-in" : "Sign in"}</DropdownMenuItem>}
                          <DropdownMenuItem onSelect={() => update(account, { off: !account.off })}>{account.off ? "Turn on" : isExisting(account.key) ? "Turn off and stop its threads and assistants" : "Turn off and stop its threads"}</DropdownMenuItem>
                          {!isExisting(account.key) && <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(account)}>Remove…</DropdownMenuItem>}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                )}
                {signingIn === account.key && <SignIn account={account} onClose={() => {
                  setSigningIn(null);
                  focus(account.key);
                }} />}
              </li>;
            })}
          </ul>
        </>
      )}
      {remote ? <p className="text-muted-foreground">Change accounts on the computer Nimis runs on.</p>
        : naming && !naming.account ? <NameForm label="" onSave={save} onCancel={cancelNaming} />
        : on && <Button variant="outline" size="sm" className="mt-1" data-focus="add" onClick={() => setNaming({})}><Plus /> Add {providerLabel(provider)} account</Button>}
      {removing && <RemoveDialog account={removing} fallsTo={accounts.length === 2 && removing.automatic && !accounts[0].automatic ? accounts[0].label : undefined} onClose={() => setRemoving(null)} fallback={() => root.current?.querySelector<HTMLElement>(`[data-focus="${removing.key}"], [data-focus="add"]`) ?? null} />}
    </div>
  );
}

/** `fallsTo`: the account that new work goes to with this one gone, though the user had left it out of Automatic. */
function RemoveDialog({ account, fallsTo, onClose, fallback }: { account: ProviderAccount; fallsTo?: string; onClose: () => void; fallback: () => HTMLElement | null }) {
  const [open, setOpen] = useState(true);
  const steps = useSignInSteps(account);
  const returnFocus = useReturnFocus(fallback);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogContent {...returnFocus} onCloseAutoFocus={(e) => {
        returnFocus.onCloseAutoFocus(e);
        onClose();
      }}>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove “{account.label}”?</AlertDialogTitle>
          <AlertDialogDescription>
            Its threads stop and can't go on, though you can still read them. Schedules set to use it won't run until you pick another account. Turning it off instead lets them go on later.{fallsTo && ` New work goes to ${fallsTo}, as the only account left.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="min-w-0 text-center text-sm text-muted-foreground sm:text-left">
          <p>Its folder stays on this computer{account.checked ? ", still signed in" : ""}. {account.checked ? "To sign it out" : "If you've signed in there, to sign it out"}, copy this command now and run it in a terminal. You can delete the folder after that.</p>
          {steps.value && <Copyable text={steps.value.replace(/login$/, "logout")} />}
          {steps.error && <p role="alert" className="mt-1.5 text-destructive">{steps.error}</p>}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => void window.nimis.removeAccount(account.key).catch(showError)}>Remove</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function useSignInSteps(account: ProviderAccount) {
  const [value, setValue] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    window.nimis.accountSignIn(account.key).then(setValue, (err) => setError(errorText(err)));
  }, [account.key]);
  return { value, error };
}

function Copyable({ text }: { text: string }) {
  return (
    <div className="mt-1.5 flex items-start gap-1.5">
      <code className="min-w-0 flex-1 rounded border bg-background px-2 py-1.5 text-left font-mono text-[11px] break-all">{text}</code>
      <Button variant="outline" size="icon-sm" aria-label="Copy command" onClick={() => void copyText(text).then(() => toast.success("Copied"), showError)}><Copy /></Button>
    </div>
  );
}

function readyText(account: ProviderAccount): string {
  return isExisting(account.key) ? `Whoever ${agentName(account.provider)} is signed in as in your terminal. Signing in to another account there changes this one too.` : "Sign-in checked. It has its own settings and sessions.";
}

function NameForm({ label, onSave, onCancel }: { label: string; onSave: (label: string) => Promise<void>; onCancel: () => void }) {
  const [text, setText] = useState(label);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  // Opened from a menu, which gives the focus back to its button as it closes.
  useEffect(() => {
    const timer = setTimeout(() => field.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, []);
  return (
    <form className="mt-1 flex flex-wrap items-center gap-2" onKeyDown={(e) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onCancel();
    }} onSubmit={(e) => {
      e.preventDefault();
      onSave(text).catch((err) => setError(errorText(err)));
    }}>
      <Input ref={field} className="h-8 min-w-40 flex-1" aria-label="Account name" placeholder="Like Work or Personal" maxLength={ACCOUNT_LABEL_MAX} value={text} onChange={(e) => setText(e.target.value)} />
      <Button type="submit" size="sm" disabled={!text.trim()}>{label ? "Save" : "Add"}</Button>
      <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
      {error && <p role="alert" className="w-full text-destructive">{error}</p>}
    </form>
  );
}

const foundText = ({ email, workspace, plan }: AccountCheck) => [email, workspace, plan].filter(Boolean).join(" · ");

/** What a passed check says: who that is, and what it takes for work to run there. */
export function checkedText(account: ProviderAccount, found: AccountCheck): string {
  const who = foundText(found);
  return [
    `${account.label} is signed in${who && ` as ${who}`}.`,
    account.off ? "Turn it on to use it." : !account.automatic && "Tick Automatic for new work to use it, or pick it for a thread.",
  ].filter(Boolean).join(" ");
}

function SignIn({ account, onClose }: { account: ProviderAccount; onClose: () => void }) {
  const steps = useSignInSteps(account);
  const again = account.checked || account.lost;
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    const timer = setTimeout(() => panel.current?.focus(), 0);
    return () => {
      open.current = false;
      clearTimeout(timer);
    };
  }, []);
  const check = async () => {
    if (checking) return;
    setChecking(true);
    setError(null);
    try {
      const found = await window.nimis.checkAccount(account.key);
      toast.success(checkedText(account, found), { duration: 10_000 });
      // They can be closed by then, with another account's open.
      if (open.current) onClose();
    } catch (err) {
      if (open.current) setError(errorText(err));
      else showError(err);
    } finally {
      setChecking(false);
    }
  };
  return (
    <div ref={panel} role="group" tabIndex={-1} aria-label={`Sign in to ${account.label}`} data-focus="sign-in" className="mt-2 rounded-md border bg-muted/30 p-3">
      <p>1. {account.checked ? "Only if it's signed out: run" : "Run"} this in a terminal and sign in to {again ? "the same account as before" : "the account you want here"}. If your browser is signed in to another one, sign out there first or use a private window. Your existing sign-in isn't changed.{account.provider === "claude" && <> This needs the <code>claude</code> command.</>}</p>
      {again && <p className="mt-1 text-muted-foreground">For another account, use Add {providerLabel(account.provider)} account instead.</p>}
      {steps.value && <Copyable text={steps.value} />}
      <p className="mt-2.5">2. Have Nimis ask {agentName(account.provider)} who is signed in. No message is sent.</p>
      {(error ?? steps.error) && <p role="alert" className="mt-1.5 text-destructive">{error ?? steps.error}</p>}
      <div className="mt-2 flex gap-2">
        <Button size="sm" onClick={() => void check()} aria-disabled={checking} className="aria-disabled:opacity-50">{checking ? "Checking…" : "Check sign-in"}</Button>
        <Button variant="ghost" size="sm" onClick={onClose}>Close</Button>
      </div>
      <p className="mt-2.5 text-muted-foreground">
        This account has its own folder, so {agentName(account.provider)}'s settings, instructions, skills, hooks and permission rules from your existing sign-in don't apply to it.
      </p>
    </div>
  );
}
