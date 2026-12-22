import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import {
  atomicPrivate,
  privateDirectory,
  readPrivate,
} from "./private-files.js";
import type { NativeRuntime } from "./managed-runtimes.js";

const profileFiles = new Set([
  "auth.json",
  "config.toml",
  "settings.json",
  "models.json",
  "model.json",
]);

export function profileDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function runtimeProfileDirectory(home: string, runtime: NativeRuntime) {
  return path.resolve(home, "runtime", "profiles", runtime);
}

async function readProfile(directory: string, legacy = false) {
  const marker = await readPrivate(
    path.join(directory, legacy ? "localmodels-auth.json" : "linger-auth.json"),
  );
  if (!marker) return;
  const { schema, files } = JSON.parse(marker);
  if (
    schema !==
      (legacy
        ? "localmodels.runtime-auth-owned/v1"
        : "linger.runtime-auth-owned/v1") ||
    !files ||
    typeof files !== "object"
  )
    throw new Error("Invalid runtime profile");
  const contents = new Map<string, string>();
  const digest = createHash("sha256");
  let modified = false;
  for (const [name, expected] of Object.entries(files)) {
    if (!profileFiles.has(name) || typeof expected !== "string")
      throw new Error("Invalid runtime profile file");
    const raw = await readPrivate(path.join(directory, name));
    if (raw === undefined) throw new Error("Incomplete runtime profile");
    contents.set(name, raw);
    // Native CLIs can refresh credentials. Keep the binding but never overwrite edits.
    if (profileDigest(raw) !== expected) modified = true;
    digest.update(name).update(raw);
  }
  if (contents.size)
    return { directory, contents, modified, fingerprint: digest.digest("hex") };
}

/** Only a complete, owned profile may redirect a host login. Kit-owned profiles stay read-only. */
export async function readRuntimeProfile(home: string, runtime: NativeRuntime) {
  return (
    (await readProfile(runtimeProfileDirectory(home, runtime))) ??
    readProfile(
      path.resolve(home, "runtime", "harness", "runtime", runtime),
      true,
    )
  );
}

export async function saveRuntimeProfile(
  home: string,
  runtime: NativeRuntime,
  contents: Record<string, string>,
) {
  const directory = runtimeProfileDirectory(home, runtime);
  await privateDirectory(directory);
  const previous = await readProfile(directory);
  if (previous?.modified)
    throw new Error("Managed runtime profile was changed");
  for (const name of profileFiles) {
    if (
      !previous?.contents.has(name) &&
      (await readPrivate(path.join(directory, name))) !== undefined
    )
      throw new Error("Unmanaged runtime profile file");
  }
  const files: Record<string, string> = {};
  for (const [name, text] of Object.entries(contents)) {
    if (!profileFiles.has(name))
      throw new Error("Invalid runtime profile file");
    files[name] = profileDigest(text);
  }
  // A native key must never inherit a previous custom provider's endpoint.
  for (const name of previous?.contents.keys() ?? []) {
    if (!Object.hasOwn(contents, name)) await rm(path.join(directory, name));
  }
  for (const [name, text] of Object.entries(contents))
    await atomicPrivate(path.join(directory, name), text);
  await atomicPrivate(
    path.join(directory, "linger-auth.json"),
    JSON.stringify({ schema: "linger.runtime-auth-owned/v1", files }),
  );
}
