import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const srcDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(srcDir, "..");
const repoRoot = path.resolve(pkgDir, "../..");

function listFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFiles(abs));
    } else if (entry.isFile()) {
      results.push(abs);
    }
  }
  return results.sort();
}

describe("@open-skydive/core workspace sync & invariants", () => {
  it("contains zero process.env reads inside packages/open-skydive/src", () => {
    const files = listFiles(srcDir).filter(
      (file) => !file.endsWith(".test.ts"),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content, `Unexpected process env read in ${file}`).not.toMatch(
        /\bprocess\.env\b/,
      );
    }
  });

  it("declares @open-skydive/core subpath exports and check scripts", () => {
    const pkg = JSON.parse(
      readFileSync(path.join(pkgDir, "package.json"), "utf8"),
    ) as {
      readonly name: string;
      readonly exports: Record<string, Record<string, string>>;
      readonly scripts: Record<string, string>;
    };
    expect(pkg.name).toBe("@open-skydive/core");
    expect(pkg.exports["."]?.types).toBe("./src/index.ts");
    expect(pkg.exports["./protocol"]?.types).toBe("./src/protocol/index.ts");
    expect(pkg.scripts.typecheck).toBeTruthy();
    expect(pkg.scripts.lint).toBeTruthy();
    expect(pkg.scripts.test).toBeTruthy();
  });

  it("stages flat macOS Swift companion sources and Info.plist", () => {
    const swiftDir = path.join(repoRoot, "apps/desktop/packaging/mac/skydive");
    expect(existsSync(path.join(swiftDir, "main.swift"))).toBe(true);
    expect(existsSync(path.join(swiftDir, "SkydiveCoordinator.swift"))).toBe(
      true,
    );
    const plist = readFileSync(path.join(swiftDir, "Info.plist"), "utf8");
    expect(plist).toContain("<string>com.heylinger.skydive</string>");
    expect(plist).toContain("<string>14.0</string>");
    expect(plist).toContain("<key>LSUIElement</key>");
    expect(plist).toContain("<key>NSMicrophoneUsageDescription</key>");
    expect(plist).toContain("<key>NSScreenCaptureUsageDescription</key>");
  });

  it("matches sibling open-skydive repository when present", () => {
    const adjacent = path.resolve(repoRoot, "../open-skydive");
    const sibling =
      process.env.OPEN_SKYDIVE_DIR?.trim() ||
      (existsSync(path.join(adjacent, "packages/core/src"))
        ? adjacent
        : path.join(os.homedir(), "open-skydive"));
    if (!existsSync(path.join(sibling, "packages/core/src"))) {
      return;
    }
    const output = execFileSync(
      process.execPath,
      [
        path.join(repoRoot, "scripts/sync-open-skydive.mjs"),
        "--check",
        "--source",
        sibling,
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    expect(output).toContain("open-skydive sync parity OK");
  });
});
