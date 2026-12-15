// Reapply just the changed leaves of nested preferences to the current value.
// A phone editing the start time mustn't reset another client's end time.
export function mergeEdits<T>(before: T, edit: T, current: T): T {
  if (JSON.stringify(before) === JSON.stringify(edit)) return current;
  if (!before || !edit || !current || typeof before !== "object" || typeof edit !== "object" ||
      typeof current !== "object" || Array.isArray(edit)) return edit;
  const result = { ...current };
  for (const key of new Set([...Object.keys(before), ...Object.keys(edit)]) as Set<keyof T>) {
    if (JSON.stringify(before[key]) === JSON.stringify(edit[key])) continue;
    // An override edited from an old watch list must never restart a watch
    // that another device has removed.
    if (Object.hasOwn(before, key) && !Object.hasOwn(current, key) && typeof before[key] === "object") continue;
    if (!Object.hasOwn(edit, key)) delete result[key];
    else result[key] = mergeEdits(before[key], edit[key], current[key]);
  }
  return result;
}
