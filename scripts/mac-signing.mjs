import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const config = join(process.env.NIMIS_SMOKE_DIR || join(homedir(), ".nimis"), "mac-signing.sha1");
const name = "nimis Local Code Signing";
export const bundleId = "com.rigidity.nimis";
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
const codesign = (...args) => run("/usr/bin/codesign", ...args);

export function configuredSigner(file = config) {
  let value;
  try {
    value = readFileSync(file, "utf8").trim();
  } catch (cause) {
    throw Error(`Cannot read ${file}. See Installing on macOS in README.md.`, { cause });
  }
  if (!/^[a-f0-9]{40}$/i.test(value)) throw Error(`Expected one certificate SHA-1 fingerprint in ${file}`);
  return value.toLowerCase();
}

function checkIdentity(pin, list) {
  const matches = list.split("\n").filter(line => {
    const match = /^\s*\d+\)\s+([\da-f]{40})\s+"([^"]+)"\s*$/i.exec(line);
    return match && match[1].toLowerCase() === pin && match[2] === name;
  });
  if (matches.length !== 1)
    throw Error(`Expected one valid "${name}" code signing identity matching ${config}. Check Keychain access and expiry.`);
}

export function requirement(pin) {
  if (!/^[a-f0-9]{40}$/.test(pin)) throw Error("Invalid certificate fingerprint");
  return `identifier "${bundleId}" and certificate leaf = H"${pin}"`;
}

// Check both the actual signer and what macOS will remember for future updates.
// A signature with a permissive DR could pass the external requirement alone.
export function verifySigner(app, pin, allowLegacy = false, sign = codesign) {
  const dr = sign("-d", "-r-", app);
  if (allowLegacy && /^# designated => cdhash H"[a-f0-9]{40}"( or cdhash H"[a-f0-9]{40}")*$/.test(dr)) {
    // Only migrate an actual ad hoc signature.
    const details = signatureDetails(app);
    if (/^Signature=adhoc$/m.test(details)) return;
  }
  const expected = requirement(pin);
  if (dr !== "designated => " + expected) throw Error(`Unexpected signing requirement for ${app}. Check ${config}.`);
  sign("--verify", "--strict", "-R=" + expected, app);
}

function signatureDetails(app) {
  // codesign prints signature metadata on stderr, requirements on stdout.
  const result = spawnSync("/usr/bin/codesign", ["-d", "-vvv", app], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(result.stderr);
  return result.stderr;
}

export function buildSeal(app, pin) {
  const hash = /^CDHash=([a-f0-9]{40})$/m.exec(signatureDetails(app));
  if (!hash) throw Error("Missing Nimis code directory hash");
  return pin + ":" + hash[1];
}

export function signApproved(app, pin, seal, execute = run) {
  if (buildSeal(app, pin) !== seal) throw Error("Package or configured identity changed since approval");
  signBundle(app, pin, execute);
}

export function signBundle(app, pin, execute = run) {
  checkIdentity(pin, execute("/usr/bin/security", "find-identity", "-v", "-p", "codesigning"));
  // Nested Electron code is already sealed. Only the responsible app gets
  // this identity and its bundle-specific requirement.
  execute("/usr/bin/codesign", "--force", "--timestamp=none", "--sign", pin,
    "-r=designated => " + requirement(pin), app);
}
