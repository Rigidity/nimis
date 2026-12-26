/** A script's arguments, without the `--` that npm needed before them and pnpm passes on, wherever it comes. */
export const scriptArgs = (argv = process.argv): string[] => argv.slice(2).filter((arg) => arg !== "--");
