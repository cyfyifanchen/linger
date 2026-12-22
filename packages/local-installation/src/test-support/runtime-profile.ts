import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { profileDigest } from "../runtime-profile.js";

export async function markProfile(directory: string, names: string[]) {
  const files: Record<string, string> = {};
  for (const name of names)
    files[name] = profileDigest(
      await readFile(path.join(directory, name), "utf8"),
    );
  await writeFile(
    path.join(directory, "localmodels-auth.json"),
    JSON.stringify({ schema: "localmodels.runtime-auth-owned/v1", files }),
    { mode: 0o600 },
  );
}
