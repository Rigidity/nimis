/** What went wrong, for a log or for the user. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
