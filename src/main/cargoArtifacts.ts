import { lstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Every cache folder's tag starts with this (https://bford.info/cachedir/), and Cargo's says who made it. */
const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55";
const CARGO_TAG = "created by cargo";

export async function taggedByCargo(target: string): Promise<boolean> {
  const tag = join(target, "CACHEDIR.TAG");
  const info = lstatSync(tag, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size > 4096) return false;
  const text = await readFile(tag, "utf8");
  return text.startsWith(CACHE_TAG) && text.includes(CARGO_TAG);
}

/** A legacy build script executable or its dependency list. A prefix also matches local notes. */
export const BUILD_SCRIPT = /^build[-_]script[-_]build(-[0-9a-f]{16})?(\.d)?$/;
export const HASHED = /.-[0-9a-f]{16}$/;
/** A session of incremental compilation, or its lock file: s-<time>-<random>-<hash>, s-<time>-<random>.lock. */
export const SESSION = /^s-[0-9a-z]{8,13}-[0-9a-z]{4,8}(-[0-9a-z]+|\.lock)$/;
/** A file named with the hash of what was compiled, and with an ending the compiler only uses next to a program. */
const BESIDE_PROGRAM = /.-[0-9a-f]{16}\.(d|dwp)$/;
/** The other endings of files named with that hash. */
const ENDINGS = ["o", "rlib", "rmeta", "so", "dylib", "dll", "a", "lib", "exp", "exe", "pdb", "ilk", "wasm", "dwo"];
const COMPILED = new RegExp(`^(.+-[0-9a-f]{16})\\.(${ENDINGS.join("|")})$`);

/** The names Cargo gives programs and their companion files, including files beside a program that a test might have written. */
export function compiledFile(name: string, names: Set<string>): boolean {
  if (BESIDE_PROGRAM.test(name) || /\.rcgu\.(o|dwo)$/.test(name)) return true;
  const [, stem] = COMPILED.exec(name) ?? [];
  if (stem) return !names.has(stem);
  if (name.endsWith(".d")) return names.has(name.slice(0, -2));
  return !name.includes(".") && names.has(`${name}.d`) && !ENDINGS.some((ending) => names.has(`${name}.${ending}`));
}
