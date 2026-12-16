import { execFile } from "node:child_process";

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;

interface PluginCommand {
  readonly command?: string;
  readonly npm_package?: string;
}

interface PluginManifest extends PluginCommand {
  readonly id: string;
  readonly name: string;
  readonly connectors?: readonly (PluginCommand & {
    readonly transport: "stdio" | "http";
    readonly data_file?: unknown;
  })[];
}

// Validate with the Computer's discovery rules before provisioning. Send only
// metadata, never the archive or executable payloads.
export async function parsePluginBundle(
  entries: ReadonlyMap<string, Buffer>,
  daemon: string,
) {
  const manifestJson = entries.get("manifest.json");
  if (
    !manifestJson &&
    ["linger-plugin.yaml", "manifest.yaml", "manifest.yml"].some((name) =>
      entries.has(name),
    )
  ) {
    throw new Error(
      "Repackage this ZIP with a manifest.json declaring its runtime, connectors or skills.",
    );
  }
  const bundledSkills = new Map<string, Map<string, Buffer>>();
  const standalone =
    !manifestJson &&
    entries.has("SKILL.md") &&
    ![...entries.keys()].some((key) => key.startsWith("skills/"));
  if (standalone) {
    const files = new Map(entries);
    files.delete("icon.svg");
    bundledSkills.set("", files);
  } else {
    for (const [key, buf] of entries) {
      if (!key.startsWith("skills/")) continue;
      const slash = key.indexOf("/", 7);
      if (slash < 8) throw new Error("Invalid bundled Skill path.");
      const name = key.slice(7, slash);
      if (!bundledSkills.has(name)) bundledSkills.set(name, new Map());
      bundledSkills.get(name)!.set(key.slice(slash + 1), buf);
    }
  }
  const metadata = JSON.stringify({
    manifest: manifestJson?.toString("base64"),
    icon: entries.get("icon.svg")?.toString("base64"),
    skills: Array.from(bundledSkills, ([folder, files]) => ({
      folder,
      markdown: files.get("SKILL.md")?.toString("base64"),
      sizes: Array.from(files.values(), (file) => file.length),
    })),
  });
  const serialized = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      daemon,
      ["plugin-manifest"],
      { timeout: 15000, windowsHide: true },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(
              err.code === 1 && stderr.trim()
                ? stderr.trim().slice(0, 256)
                : "Could not validate plugin. Update Linger Computer and try again.",
            ),
          );
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(metadata);
  });
  const manifest = JSON.parse(serialized) as PluginManifest;
  if (!PLUGIN_ID_PATTERN.test(manifest.id) || !manifest.name)
    throw new Error("Invalid plugin metadata.");
  if (standalone) {
    const files = bundledSkills.get("")!;
    bundledSkills.clear();
    bundledSkills.set(manifest.name, files);
  }
  return { manifest, bundledSkills, serialized };
}
