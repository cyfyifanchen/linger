import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { canonicalLfBytes } from "../../sync-install-stack-pin.mjs";
import {
  STACK_PS1_PATH,
  STACK_SH_PATH,
  stripManagedStackRegions,
} from "./stack-regions.mjs";
import { parseStackPs1, parseStackSh } from "./stack-scripts.mjs";

function firstDifferingLine(beforeText, afterText) {
  const beforeLines = beforeText.split("\n");
  const afterLines = afterText.split("\n");
  const limit = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < limit; i += 1) {
    if (beforeLines[i] !== afterLines[i]) {
      return { line: i + 1, before: beforeLines[i], after: afterLines[i] };
    }
  }
  return undefined;
}

export function assertNoUnauthorizedScriptBodyChanges({
  root,
  stackShBytes,
  stackPs1Bytes,
  allowScriptBodyChanges = false,
}) {
  const checks = [
    {
      kind: "sh",
      relPath: STACK_SH_PATH,
      nextBytes: canonicalLfBytes(stackShBytes),
    },
    {
      kind: "ps1",
      relPath: STACK_PS1_PATH,
      nextBytes: canonicalLfBytes(stackPs1Bytes),
    },
  ];
  const changedScripts = [];
  const failureDetails = [];

  for (const { kind, relPath, nextBytes } of checks) {
    const fullPath = path.join(root, relPath);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing committed launcher script: ${relPath}`);
    }
    const committedText = canonicalLfBytes(readFileSync(fullPath)).toString(
      "utf8",
    );
    const fetchedText = nextBytes.toString("utf8");
    const committed = stripManagedStackRegions(
      committedText,
      kind,
      `committed ${relPath}`,
    );
    const fetched = stripManagedStackRegions(
      fetchedText,
      kind,
      `fetched ${relPath}`,
    );

    let strictBlockSyntaxFailed = false;
    try {
      if (kind === "sh") {
        parseStackSh(fetchedText, `fetched ${relPath}`, { strictSyntax: true });
      } else {
        parseStackPs1(fetchedText, `fetched ${relPath}`, {
          strictSyntax: true,
        });
      }
    } catch (error) {
      if (!allowScriptBodyChanges) throw error;
      strictBlockSyntaxFailed = true;
    }

    if (committed.stripped !== fetched.stripped) {
      changedScripts.push(relPath);
      const first = firstDifferingLine(committed.stripped, fetched.stripped);
      failureDetails.push(
        `${relPath} changed outside pin/bootstrap blocks (line ${first?.line ?? "?"}: ${JSON.stringify(first?.before)} -> ${JSON.stringify(first?.after)})`,
      );
    } else if (strictBlockSyntaxFailed) {
      changedScripts.push(relPath);
    }
  }

  if (changedScripts.length > 0 && !allowScriptBodyChanges) {
    throw new Error(
      `Refusing unauthenticated launcher script body changes outside '# >>> release pin' / '# >>> bootstrap targets' (re-run with --allow-script-body-changes after reviewing upstream diff):\n- ${failureDetails.join("\n- ")}`,
    );
  }
  return {
    changedScripts,
    stackShBodyChanged: changedScripts.includes(STACK_SH_PATH),
    stackPs1BodyChanged: changedScripts.includes(STACK_PS1_PATH),
  };
}
