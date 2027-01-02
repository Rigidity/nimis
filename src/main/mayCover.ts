/**
 * Whether a hook's matcher, a tool's name, a list of them or a pattern, may cover any of these tools. Both providers
 * leave it out, or write "*", for all. One that can't be read counts.
 */
export function mayCover(matcher: string | null | undefined, tools: string[]): boolean {
  if (!matcher || matcher === "*" || matcher.split(/[,|]/).some((name) => tools.includes(name.trim()))) return true;
  try {
    const pattern = new RegExp(matcher);
    return tools.some((tool) => pattern.test(tool));
  } catch {
    return true;
  }
}
