import { isMac } from "./shortcuts";

/** The composer's button that queues the message for after the turn, rather than adding it to the running one. */
export const QUEUE_LATER = "queue-later";
export const queueLaterKeys = (mac = isMac) => (mac ? "⌥Return" : "Alt+Enter");

/** Whether the composer was sent with that button. */
export const queuesForLater = (submit: object): boolean =>
  ((submit as Partial<SubmitEvent>).submitter as Partial<HTMLButtonElement> | null | undefined)?.name === QUEUE_LATER;

/** Sends the form with that button, if it's there to press. */
export function queueLater(form: HTMLFormElement | null): boolean {
  const button = form?.querySelector<HTMLButtonElement>(`button[name="${QUEUE_LATER}"]`);
  if (!button || button.disabled) return false;
  form!.requestSubmit(button);
  return true;
}
