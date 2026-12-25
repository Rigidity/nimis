import { bundledLanguagesInfo, type BundledLanguage } from "shiki";

/** The Shiki language a file is highlighted as, by its extension (or a code fence, by its hint), or "text" when Shiki doesn't know it. */
export function codeLanguage(path: string): BundledLanguage {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  const aliases: Record<string, string> = {
    mjs: "js",
    cjs: "js",
    mts: "ts",
    h: "cpp",
    rs: "rust",
    py: "python",
    rb: "ruby",
    sh: "bash",
    yml: "yaml",
    kt: "kotlin",
    cs: "csharp",
    md: "markdown",
    golang: "go",
    patch: "diff",
  };
  const id = aliases[extension] ?? extension;
  return (bundledLanguagesInfo.find((l) => l.id === id || l.aliases?.includes(id))?.id ?? "text") as BundledLanguage;
}
