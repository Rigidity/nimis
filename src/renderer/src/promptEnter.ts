type EnterKey = Pick<KeyboardEvent, "shiftKey" | "ctrlKey" | "metaKey" | "isComposing">;

/** Leave Return to the textarea on touch screens so the keyboard handles selection and caret placement. */
export function shouldSubmitOnEnter(key: EnterKey, touch: boolean, composing: boolean): boolean {
  if (composing || key.isComposing || key.shiftKey) return false;
  return !touch || key.ctrlKey || key.metaKey;
}
