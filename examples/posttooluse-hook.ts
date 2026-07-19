#!/usr/bin/env bun
/**
 * Minimal Claude Code PostToolUse hook using bytepress.
 *
 * Reads the PostToolUse payload from stdin, compresses large tool output,
 * and emits a JSON response carrying `hookSpecificOutput.updatedToolOutput`
 * so the harness replaces the tool output the model sees. The full original
 * is stashed in the bytepress store and can be recovered any time with:
 *
 *   bp-retrieve <hash> [--range a:b]
 *
 * Wire it up via .claude/settings.json — see settings-snippet.json.
 *
 * Fail-open invariant: malformed stdin, an unwritable store, or any other
 * thrown error all result in empty stdout and exit 0 — the harness then
 * sees no `updatedToolOutput` and keeps the original tool output
 * byte-identical.
 */

import {
  buildHookOutput,
  compressToolOutput,
  loadBpConfig,
} from "../src/bytepress";
// When using the published package instead:
// import { buildHookOutput, compressToolOutput, loadBpConfig } from "bytepress";

async function readStdin(timeoutMs: number): Promise<string> {
  const chunks: Buffer[] = [];
  const timer = setTimeout(() => process.exit(0), timeoutMs);
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  clearTimeout(timer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  try {
    const input = await readStdin(5000);
    const payload = JSON.parse(input) as {
      tool_name?: string;
      tool_response?: unknown;
      session_id?: string | null;
    };
    const cfg = loadBpConfig(process.env);
    const result = compressToolOutput(payload, cfg);
    if (result) {
      console.log(JSON.stringify(buildHookOutput(result, payload.tool_response)));
    }
  } catch (err) {
    // Fail-open: any error (bad JSON, unwritable store, etc.) -> no output.
    // stderr is safe here: PostToolUse stderr is not echoed back into the
    // agent's context, so this cannot trigger an injection/loop risk that a
    // stdout write would; it still leaves a signal for an operator.
    try {
      console.error(
        `[bytepress-hook] fail-open: ${err instanceof Error ? err.message : String(err)}`,
      );
    } catch {
      // stderr write itself must never throw / never block fail-open exit.
    }
  }
}

main();
