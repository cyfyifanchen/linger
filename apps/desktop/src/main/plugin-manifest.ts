import path from "node:path";
import { isRecord } from "@linger/service-kit";

const MAX_ICON_SVG_BYTES = 16 * 1024;
const HARNESS_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/u;
const NPM_PACKAGE_SPEC_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@[a-zA-Z0-9.+_-]{1,64})?$/u;
const RESERVED_CONNECTOR_IDS = new Set(["computer", "browser", "teamhub"]);

const RESERVED_IDS = new Set([
  "codex",
  "claude",
  "pi",
  "antigravity",
  "acp",
  "local-policy",
]);

const FORBIDDEN_EXACT_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "SHELL",
  "COMSPEC",
  "PWD",
  "TMPDIR",
  "TMP",
  "TEMP",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "NODE_REDIRECT_WARNINGS",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "PERL5OPT",
  "RUBYOPT",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "IFS",
  "CDPATH",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "SERVICE_TOKEN",
]);

const FORBIDDEN_ENV_PREFIXES = [
  "LD_",
  "DYLD_",
  "LINGER_",
  "TEAMHUB_",
  "RUNNER_GATEWAY_",
  "MIRROR_",
  "ELECTRON_",
  "UV_",
  "NPM_CONFIG_",
] as const;

interface PluginEnvKeyManifest {
  readonly key: string;
  readonly label: string;
  readonly secret: boolean;
  readonly required?: boolean;
  readonly placeholder?: string;
}

interface PluginConnectorManifest {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly transport: "stdio" | "http";
  readonly command?: string;
  readonly args?: readonly string[];
  readonly npm_package?: string;
  readonly url?: string;
  readonly auth_env?: string;
  readonly data_file?: {
    readonly env: string;
    readonly name: string;
    readonly legacy_files?: readonly string[];
  };
}

interface NormalizedPluginManifest {
  readonly id: string;
  readonly name: string;
  readonly plugin_version?: string;
  readonly icon_svg?: string;
  readonly description?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly npm_package?: string;
  readonly install_hint?: string;
  readonly connectors?: readonly PluginConnectorManifest[];
  readonly docs_url?: string;
  readonly subscription_url?: string;
  readonly allowed_env?: readonly PluginEnvKeyManifest[];
}

function isForbiddenPluginEnvKey(key: string): boolean {
  if (!ENV_KEY_PATTERN.test(key)) return true;
  if (FORBIDDEN_EXACT_ENV_KEYS.has(key)) return true;
  return FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function sanitizePluginIconSvg(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    Buffer.byteLength(trimmed, "utf8") > MAX_ICON_SVG_BYTES ||
    trimmed.includes("\0")
  ) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (
    !lower.startsWith("<svg") ||
    !lower.endsWith("</svg>") ||
    lower.includes("<!doctype") ||
    lower.includes("<!entity") ||
    lower.includes("<?") ||
    lower.includes("<script") ||
    lower.includes("<foreignobject") ||
    lower.includes("<iframe") ||
    lower.includes("<image") ||
    lower.includes("<feimage") ||
    lower.includes("<object") ||
    lower.includes("<embed") ||
    lower.includes("javascript:") ||
    lower.includes("vbscript:") ||
    lower.includes("data:") ||
    /\bon[a-z]+\s*=/iu.test(trimmed) ||
    /\b(?:href|src)\s*=\s*["']\s*(?!#)/iu.test(trimmed) ||
    /url\s*\(/iu.test(trimmed) ||
    /@import/iu.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseSkillMarkdownFrontmatter(
  rawText: string,
): { readonly name: string; readonly description: string } | undefined {
  const normalized = rawText.replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("---\n")) return undefined;
  let end = normalized.indexOf("\n---\n", 4);
  if (end < 0 && normalized.endsWith("\n---")) {
    end = normalized.length - 4;
  }
  if (end <= 4) return undefined;
  const block = normalized.slice(4, end);
  let name = "";
  let description = "";
  for (const line of block.split("\n")) {
    const match = /^([a-zA-Z0-9_-]+):\s*(.+)$/u.exec(line.trim());
    if (!match) continue;
    const key = match[1]!;
    const val = unquoteYamlScalar(match[2]!);
    if (key === "name") name = val;
    if (key === "description") description = val;
  }
  if (
    !SKILL_NAME_PATTERN.test(name) ||
    name.length > 64 ||
    description.length === 0
  ) {
    return undefined;
  }
  return { name, description: description.slice(0, 1024) };
}

function collectBundledSkillFiles(
  entries: ReadonlyMap<string, Buffer>,
): ReadonlyMap<string, ReadonlyMap<string, Buffer>> {
  const bySkill = new Map<string, Map<string, Buffer>>();
  const rootSkillBuf = entries.get("SKILL.md");
  const hasExplicitSkillsDir = [...entries.keys()].some((k) =>
    k.startsWith("skills/"),
  );

  if (rootSkillBuf && !hasExplicitSkillsDir && !entries.has("manifest.json")) {
    const parsed = parseSkillMarkdownFrontmatter(rootSkillBuf.toString("utf8"));
    if (!parsed) {
      throw new Error(
        "Root SKILL.md must include valid YAML frontmatter with name and description.",
      );
    }
    const files = new Map<string, Buffer>();
    for (const [key, buf] of entries) {
      if (key === "icon.svg") continue;
      files.set(key, buf);
    }
    bySkill.set(parsed.name, files);
    return bySkill;
  }

  for (const [key, buf] of entries) {
    if (!key.startsWith("skills/")) continue;
    const rest = key.slice("skills/".length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx <= 0) continue;
    const skillName = rest.slice(0, slashIdx);
    const relPath = rest.slice(slashIdx + 1);
    if (
      !SKILL_NAME_PATTERN.test(skillName) ||
      skillName.length > 64 ||
      relPath.length === 0
    ) {
      throw new Error(`Invalid bundled skill path "${key}".`);
    }
    let bucket = bySkill.get(skillName);
    if (!bucket) {
      bucket = new Map<string, Buffer>();
      bySkill.set(skillName, bucket);
    }
    bucket.set(relPath, buf);
  }

  for (const [skillName, files] of bySkill) {
    const manifestBuf = files.get("SKILL.md");
    if (!manifestBuf) {
      throw new Error(`Bundled skill "${skillName}" is missing SKILL.md.`);
    }
    const parsed = parseSkillMarkdownFrontmatter(manifestBuf.toString("utf8"));
    if (!parsed || parsed.name !== skillName) {
      throw new Error(
        `Bundled skill "${skillName}" SKILL.md frontmatter name must match its folder name.`,
      );
    }
  }
  return bySkill;
}

function classifyConnectorHostname(rawHostname: string): {
  readonly allowed: boolean;
  readonly isPrivate: boolean;
} {
  let host = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/gu, "");
  if (host.length === 0) {
    return { allowed: false, isPrivate: false };
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1]!, 16);
    const lo = Number.parseInt(mappedHex[2]!, 16);
    host = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  } else if (host.startsWith("::ffff:")) {
    host = host.slice("::ffff:".length);
  }

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4) {
    const [a, b, c, d] = ipv4.slice(1).map((part) => Number.parseInt(part, 10));
    if ([a, b, c, d].some((octet) => octet === undefined || octet > 255)) {
      return { allowed: false, isPrivate: false };
    }
    if (
      a === 0 ||
      (a === 169 && b === 254) ||
      (a! >= 224 && a! <= 239) ||
      (a === 255 && b === 255 && c === 255 && d === 255) ||
      (a === 100 && b === 100 && c === 100 && d === 200)
    ) {
      return { allowed: false, isPrivate: false };
    }
    const isPrivate =
      a === 127 ||
      a === 10 ||
      (a === 172 && b! >= 16 && b! <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b! >= 64 && b! <= 127);
    return { allowed: true, isPrivate };
  }

  if (host.includes(":")) {
    if (
      host === "::" ||
      host === "fd00:ec2::254" ||
      /^fe[89ab][0-9a-f]?:/u.test(host) ||
      host.startsWith("ff")
    ) {
      return { allowed: false, isPrivate: false };
    }
    const isPrivate = host === "::1" || /^f[cd][0-9a-f]{2}:/u.test(host);
    return { allowed: true, isPrivate };
  }

  if (
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "instance-data.ec2.internal"
  ) {
    return { allowed: false, isPrivate: false };
  }
  const isPrivate =
    host === "localhost" || host.endsWith(".local") || !host.includes(".");
  return { allowed: true, isPrivate };
}

function validateConnectorHttpUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Connector url must be a valid URL.");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error("Connector url must not include credentials or fragments.");
  }
  const classified = classifyConnectorHostname(parsed.hostname);
  if (!classified.allowed) {
    throw new Error("Connector url host is forbidden.");
  }
  if (parsed.protocol === "https:") {
    return trimmed;
  }
  if (parsed.protocol === "http:" && classified.isPrivate) {
    return trimmed;
  }
  throw new Error(
    "Connector url must use https:// (or http:// for localhost and private network endpoints).",
  );
}

function normalizeConnectorManifests(
  rawConnectors: unknown,
): PluginConnectorManifest[] | undefined {
  if (rawConnectors === undefined) return undefined;
  if (!Array.isArray(rawConnectors) || rawConnectors.length > 16) {
    throw new Error("connectors must be a list of at most 16 MCP servers.");
  }
  const seen = new Set<string>();
  return rawConnectors.map((entry) => {
    if (!isRecord(entry)) {
      throw new Error("Each connector entry must be an object.");
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (
      !HARNESS_ID_PATTERN.test(id) ||
      RESERVED_CONNECTOR_IDS.has(id) ||
      seen.has(id)
    ) {
      throw new Error(
        `Connector id "${id}" is invalid, reserved, or duplicate.`,
      );
    }
    seen.add(id);

    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (name.length === 0 || name.length > 120) {
      throw new Error(
        `Connector "${id}" requires a display name (1-120 chars).`,
      );
    }
    const description =
      typeof entry.description === "string" && entry.description.trim()
        ? entry.description.trim().slice(0, 280)
        : undefined;
    const transport =
      typeof entry.transport === "string"
        ? entry.transport.trim().toLowerCase()
        : "";
    const authEnv =
      typeof entry.auth_env === "string" && entry.auth_env.trim()
        ? entry.auth_env.trim()
        : undefined;
    if (authEnv && isForbiddenPluginEnvKey(authEnv)) {
      throw new Error(
        `Connector auth_env "${authEnv}" is invalid or forbidden.`,
      );
    }

    let dataFile: PluginConnectorManifest["data_file"];
    if (entry.data_file !== undefined) {
      const file = entry.data_file;
      if (
        transport !== "stdio" ||
        !isRecord(file) ||
        typeof file.env !== "string" ||
        isForbiddenPluginEnvKey(file.env) ||
        typeof file.name !== "string" ||
        !/^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,62}[a-zA-Z0-9_-])?$/u.test(
          file.name,
        ) ||
        /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(file.name)
      ) {
        throw new Error(
          `Connector "${id}" requires a safe stdio data file name and environment key.`,
        );
      }
      const legacy = file.legacy_files;
      if (
        legacy !== undefined &&
        (!Array.isArray(legacy) ||
          legacy.length > 8 ||
          legacy.some(
            (item) =>
              typeof item !== "string" ||
              item.length > 512 ||
              !item
                .split("/")
                .every((part) =>
                  /^[a-zA-Z0-9@_-][a-zA-Z0-9@_.~-]*$/u.test(part),
                ),
          ))
      ) {
        throw new Error(
          `Connector "${id}" requires package-relative data_file legacy paths.`,
        );
      }
      dataFile = {
        env: file.env,
        name: file.name,
        ...(legacy ? { legacy_files: legacy } : {}),
      };
    }

    if (transport === "stdio") {
      const command =
        typeof entry.command === "string" ? entry.command.trim() : "";
      if (
        command.length === 0 ||
        command.includes("\0") ||
        (!path.isAbsolute(command) &&
          (command.includes("/") || command.includes("\\")))
      ) {
        throw new Error(
          `Connector "${id}" stdio command must be a bare executable name or absolute path.`,
        );
      }
      let args: string[] | undefined;
      if (entry.args !== undefined) {
        if (
          !Array.isArray(entry.args) ||
          entry.args.length > 16 ||
          entry.args.some(
            (a) => typeof a !== "string" || a.includes("\0") || a.length > 512,
          )
        ) {
          throw new Error(`Connector "${id}" args are invalid.`);
        }
        args = entry.args.map((a) => String(a));
      }
      let npmPackage: string | undefined;
      if (typeof entry.npm_package === "string" && entry.npm_package.trim()) {
        const pkg = entry.npm_package.trim();
        if (!NPM_PACKAGE_SPEC_PATTERN.test(pkg)) {
          throw new Error(
            `Connector "${id}" npm_package must be a valid npm package specifier.`,
          );
        }
        npmPackage = pkg;
      }
      return {
        id,
        name,
        ...(description ? { description } : {}),
        transport: "stdio",
        ...(dataFile ? { data_file: dataFile } : {}),
        command,
        ...(args && args.length > 0 ? { args } : {}),
        ...(npmPackage ? { npm_package: npmPackage } : {}),
        ...(authEnv ? { auth_env: authEnv } : {}),
      };
    }

    if (transport === "http") {
      const rawUrl = typeof entry.url === "string" ? entry.url : "";
      const url = validateConnectorHttpUrl(rawUrl);
      return {
        id,
        name,
        ...(description ? { description } : {}),
        transport: "http",
        url,
        ...(authEnv ? { auth_env: authEnv } : {}),
      };
    }

    throw new Error(`Connector "${id}" transport must be "stdio" or "http".`);
  });
}

function pluginLink(key: "docs_url" | "subscription_url", raw: unknown) {
  if (raw === undefined || raw === "") return;
  const url = typeof raw === "string" ? raw.trim() : "";
  const parsed = URL.parse(url);
  if (
    !parsed ||
    url.length > 512 ||
    (parsed.protocol !== "https:" &&
      !(key === "docs_url" && parsed.protocol === "http:")) ||
    parsed.username ||
    parsed.password ||
    /[?#\\]/u.test(url) ||
    !/^https?:\/\//iu.test(url)
  ) {
    throw new Error(
      `${key} must be a valid ${key === "docs_url" ? "HTTP or " : ""}HTTPS URL without credentials, query or fragment.`,
    );
  }
  return url;
}

export function parsePluginBundle(entries: ReadonlyMap<string, Buffer>) {
  const iconFileBuf = entries.get("icon.svg");
  const iconFileSvg = iconFileBuf ? iconFileBuf.toString("utf8") : undefined;
  const bundledSkills = collectBundledSkillFiles(entries);

  let rawManifest: unknown;
  const manifestJson = entries.get("manifest.json");
  if (manifestJson) {
    try {
      rawManifest = JSON.parse(manifestJson.toString("utf8")) as unknown;
    } catch {
      throw new Error("manifest.json is not valid JSON.");
    }
  } else {
    if (
      ["linger-plugin.yaml", "manifest.yaml", "manifest.yml"].some((file) =>
        entries.has(file),
      )
    ) {
      throw new Error(
        "Repackage this ZIP with a manifest.json declaring its runtime, connectors or skills.",
      );
    }
    if (bundledSkills.size > 0) {
      const firstSkillName = [...bundledSkills.keys()][0]!;
      const firstSkillBuf = bundledSkills.get(firstSkillName)?.get("SKILL.md");
      const meta = firstSkillBuf
        ? parseSkillMarkdownFrontmatter(firstSkillBuf.toString("utf8"))
        : undefined;
      const derivedId = firstSkillName.slice(0, 32).replace(/-+$/u, "");
      rawManifest = {
        id: derivedId,
        name: meta?.name ?? firstSkillName,
        description: meta?.description,
      };
    } else {
      throw new Error(
        "Plugin archive must contain manifest.json or a valid SKILL.md.",
      );
    }
  }

  if (!isRecord(rawManifest)) {
    throw new Error("Plugin manifest must be a JSON object.");
  }

  if (
    ["source", "builtin", "trusted", "credential_file"].some((key) =>
      Object.hasOwn(rawManifest, key),
    )
  ) {
    throw new Error("Plugins cannot declare trust or host credential files.");
  }

  const runtimeBlock = isRecord(rawManifest.runtime)
    ? rawManifest.runtime
    : undefined;

  const id = typeof rawManifest.id === "string" ? rawManifest.id.trim() : "";
  if (!HARNESS_ID_PATTERN.test(id) || RESERVED_IDS.has(id)) {
    throw new Error(`Plugin id "${id}" is invalid or reserved.`);
  }

  const name =
    typeof rawManifest.name === "string" ? rawManifest.name.trim() : "";
  if (name.length === 0 || name.length > 120) {
    throw new Error("Plugin manifest requires a display name (1-120 chars).");
  }

  const connectors = normalizeConnectorManifests(rawManifest.connectors);

  const rawCommand =
    typeof rawManifest.command === "string" && rawManifest.command.trim()
      ? rawManifest.command
      : typeof runtimeBlock?.command === "string"
        ? runtimeBlock.command
        : "";
  const command = rawCommand.trim();
  const hasOtherAspects =
    bundledSkills.size > 0 || Boolean(connectors && connectors.length > 0);

  if (command.length === 0 && !hasOtherAspects) {
    throw new Error(
      "Plugin manifest must provide a runtime command, connectors, or bundled skills.",
    );
  }
  if (
    command.length > 0 &&
    (command.includes("\0") ||
      (!path.isAbsolute(command) &&
        (command.includes("/") || command.includes("\\"))))
  ) {
    throw new Error(
      "Plugin command must be a bare executable name on PATH or an absolute path.",
    );
  }

  const rawArgs =
    rawManifest.args !== undefined ? rawManifest.args : runtimeBlock?.args;
  let args: string[] | undefined;
  if (rawArgs !== undefined) {
    if (!command) {
      throw new Error("Plugin args require a runtime command.");
    }
    if (
      !Array.isArray(rawArgs) ||
      rawArgs.length > 16 ||
      rawArgs.some(
        (arg) =>
          typeof arg !== "string" || arg.includes("\0") || arg.length > 512,
      )
    ) {
      throw new Error("Plugin args must be at most 16 valid argument strings.");
    }
    args = rawArgs.map((arg) => String(arg));
  }

  const rawNpmPkg =
    typeof rawManifest.npm_package === "string" &&
    rawManifest.npm_package.trim()
      ? rawManifest.npm_package
      : typeof runtimeBlock?.npm_package === "string"
        ? runtimeBlock.npm_package
        : undefined;
  let npmPackage: string | undefined;
  if (rawNpmPkg && rawNpmPkg.trim()) {
    if (!command) {
      throw new Error("Top-level npm_package requires a runtime command.");
    }
    const candidate = rawNpmPkg.trim();
    if (!NPM_PACKAGE_SPEC_PATTERN.test(candidate)) {
      throw new Error("Plugin npm_package must be a valid npm package name.");
    }
    npmPackage = candidate;
  }
  const docsUrl = pluginLink("docs_url", rawManifest.docs_url);
  const subscriptionUrl = pluginLink(
    "subscription_url",
    rawManifest.subscription_url,
  );
  if (subscriptionUrl && !command) {
    throw new Error("subscription_url requires a runtime command.");
  }

  let allowedEnv: PluginEnvKeyManifest[] | undefined;
  if (rawManifest.allowed_env !== undefined) {
    if (
      !Array.isArray(rawManifest.allowed_env) ||
      rawManifest.allowed_env.length > 16
    ) {
      throw new Error("allowed_env must be a list of at most 16 keys.");
    }
    const seenKeys = new Set<string>();
    allowedEnv = rawManifest.allowed_env.map((entry) => {
      if (!isRecord(entry)) {
        throw new Error("Each allowed_env entry must be an object.");
      }
      const key = typeof entry.key === "string" ? entry.key.trim() : "";
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      if (
        isForbiddenPluginEnvKey(key) ||
        seenKeys.has(key) ||
        label.length === 0 ||
        label.length > 120 ||
        typeof entry.secret !== "boolean"
      ) {
        throw new Error(`Environment key "${key}" is invalid or forbidden.`);
      }
      seenKeys.add(key);
      return {
        key,
        label,
        secret: entry.secret,
        ...(entry.required === true ? { required: true } : {}),
        ...(typeof entry.placeholder === "string" && entry.placeholder.trim()
          ? { placeholder: entry.placeholder.trim().slice(0, 160) }
          : {}),
      };
    });
  }

  const allowedKeySet = new Set((allowedEnv ?? []).map((item) => item.key));
  for (const conn of connectors ?? []) {
    if (conn.data_file && allowedKeySet.has(conn.data_file.env)) {
      throw new Error(
        `Connector "${conn.id}" data_file cannot override a configured environment key.`,
      );
    }
    if (conn.auth_env && !allowedKeySet.has(conn.auth_env)) {
      throw new Error(
        `Connector "${conn.id}" auth_env "${conn.auth_env}" must be declared in allowed_env.`,
      );
    }
  }

  const rawVersion =
    typeof rawManifest.plugin_version === "string"
      ? rawManifest.plugin_version.trim()
      : typeof rawManifest.version === "string"
        ? rawManifest.version.trim()
        : "";
  const rawIcon =
    typeof rawManifest.icon_svg === "string" && rawManifest.icon_svg.trim()
      ? rawManifest.icon_svg
      : iconFileSvg;
  const sanitizedIcon = sanitizePluginIconSvg(rawIcon);
  if (rawIcon && rawIcon.trim().length > 0 && !sanitizedIcon) {
    throw new Error(
      "Plugin SVG icon contains unsupported or unsafe elements/attributes.",
    );
  }

  const description =
    typeof rawManifest.description === "string" &&
    rawManifest.description.trim()
      ? rawManifest.description.trim().slice(0, 280)
      : undefined;
  const rawInstallHint =
    typeof rawManifest.install_hint === "string" &&
    rawManifest.install_hint.trim()
      ? rawManifest.install_hint
      : typeof runtimeBlock?.install_hint === "string"
        ? runtimeBlock.install_hint
        : undefined;
  const installHint = rawInstallHint?.trim()
    ? rawInstallHint.trim().slice(0, 240)
    : undefined;

  const manifest: NormalizedPluginManifest = {
    id,
    name,
    ...(rawVersion ? { plugin_version: rawVersion.slice(0, 64) } : {}),
    ...(sanitizedIcon ? { icon_svg: sanitizedIcon } : {}),
    ...(description ? { description } : {}),
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(npmPackage ? { npm_package: npmPackage } : {}),
    ...(installHint ? { install_hint: installHint } : {}),
    ...(connectors && connectors.length > 0 ? { connectors } : {}),
    ...(subscriptionUrl ? { subscription_url: subscriptionUrl } : {}),
    ...(docsUrl ? { docs_url: docsUrl } : {}),
    ...(allowedEnv && allowedEnv.length > 0 ? { allowed_env: allowedEnv } : {}),
  };
  return { manifest, bundledSkills };
}
