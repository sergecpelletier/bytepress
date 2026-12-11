import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type BpConfig = {
  readonly minBytes: number;
  readonly budgetBytes: number;
  readonly storeDir: string;
  readonly exemptTools: readonly string[];
  readonly enabled: boolean;
};

const DEFAULT_MIN_BYTES = 2048;
const DEFAULT_BUDGET_BYTES = 32768;
const DEFAULT_EXEMPT_TOOLS = [
  "Task",
  "Agent",
  "TodoWrite",
  "AskUserQuestion",
  "ExitPlanMode",
  // Devin CLI tool names: interactive/agent tools whose output is small
  // or must reach the model verbatim. `mcp_call_tool` is exempt because
  // Devin routes every MCP call through one tool name — MCP responses
  // are structured payloads the model needs intact.
  "todo_write",
  "ask_user_question",
  "mcp_call_tool",
];
const DEFAULT_STORE_DIR = ".bytepress";

function parsePositiveInt(
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return n;
}

export function loadBpConfig(
  env: Record<string, string | undefined> = {},
): BpConfig {
  const enabled = env.BYTEPRESS === "0" ? false : true;
  const minBytes = parsePositiveInt(env.BP_MIN_BYTES, DEFAULT_MIN_BYTES);
  const budgetBytes = parsePositiveInt(
    env.BP_BUDGET_BYTES,
    DEFAULT_BUDGET_BYTES,
  );

  const storeDir = env.BP_STORE_DIR ? env.BP_STORE_DIR : DEFAULT_STORE_DIR;

  let exemptTools = [...DEFAULT_EXEMPT_TOOLS];
  if (env.BP_EXEMPT_TOOLS) {
    const extra = env.BP_EXEMPT_TOOLS.split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    exemptTools = [...exemptTools, ...extra];
  }

  // Freeze so a caller holding this BpConfig cannot mutate exemptTools or
  // the scalar fields in place after loadBpConfig already validated them.
  return Object.freeze({
    minBytes,
    budgetBytes,
    storeDir,
    exemptTools: Object.freeze(exemptTools),
    enabled,
  });
}

// Shared by extractResponseText (read) and buildHookOutput (replace): a
// tool_response payload carries its text under whichever of these fields is
// present. `output` is Devin CLI's field ({success, output, error});
// `stdout`/`content` are Claude Code's. Devin is checked first — a payload
// carrying both is not a real-world shape.
const RESPONSE_TEXT_FIELDS = ["output", "stdout", "content"] as const;

// Claude Code's Read tool nests its text one level down:
// `{type: "text", file: {filePath, content, numLines, ...}}` — checked only
// after the top-level fields miss, so stdout/content keep precedence.
function nestedFileContent(
  obj: Record<string, unknown>,
): string | null {
  const file = obj.file;
  if (typeof file !== "object" || file === null || Array.isArray(file)) {
    return null;
  }
  const content = (file as Record<string, unknown>).content;
  return typeof content === "string" ? content : null;
}

function firstStringField(
  obj: Record<string, unknown>,
  keys: readonly string[],
): { key: string; value: string } | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") return { key, value };
  }
  return null;
}

export function extractResponseText(toolResponse: unknown): string | null {
  if (typeof toolResponse === "string") return toolResponse;
  if (
    toolResponse !== null &&
    typeof toolResponse === "object" &&
    !Array.isArray(toolResponse)
  ) {
    const obj = toolResponse as Record<string, unknown>;
    const match = firstStringField(obj, RESPONSE_TEXT_FIELDS);
    if (match) return match.value;
    const nested = nestedFileContent(obj);
    if (nested !== null) return nested;
  }
  return null;
}

export function shouldCompress(
  toolName: string,
  text: string,
  cfg: BpConfig,
): boolean {
  if (!cfg.enabled) return false;
  if (cfg.exemptTools.includes(toolName) || /^mcp__/.test(toolName)) {
    return false;
  }
  if (text.includes("⟦bp:")) return false;
  if (Buffer.byteLength(text, "utf8") < cfg.minBytes) return false;
  return true;
}

function isScalar(value: unknown): boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  );
}

export function isUniformObjectArray(
  parsed: unknown,
): parsed is Record<string, unknown>[] {
  if (!Array.isArray(parsed) || parsed.length < 3) return false;
  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!parsed.every(isPlainObject)) return false;
  const objs = parsed as Record<string, unknown>[];
  const firstKeys = Object.keys(objs[0]).sort();
  for (const obj of objs) {
    const keys = Object.keys(obj).sort();
    if (keys.length !== firstKeys.length) return false;
    for (let i = 0; i < keys.length; i++) {
      if (keys[i] !== firstKeys[i]) return false;
    }
    for (const k of keys) {
      if (!isScalar(obj[k])) return false;
    }
  }
  return true;
}

export function tableifyJsonArray(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse only throws SyntaxError on malformed input; any parse
    // failure here means "not tableifiable" — fall through to null so the
    // caller tries other compression paths (or leaves text untouched).
    return null;
  }
  if (!isUniformObjectArray(parsed)) return null;

  const cols = Object.keys(parsed[0]);
  const header = `⟦bp-table cols=${cols.join(",")}⟧`;
  const rows = parsed.map((obj) =>
    cols.map((c) => String(obj[c])).join("\t"),
  );
  const table = [header, ...rows].join("\n");

  if (Buffer.byteLength(table, "utf8") >= Buffer.byteLength(text, "utf8")) {
    return null;
  }
  return table;
}

export function truncateAtUtf8Boundary(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  // Back off while we're in the middle of a multi-byte UTF-8 sequence.
  // A continuation byte has the form 10xxxxxx (0x80-0xBF).
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

export function truncateAtUtf8BoundaryStart(
  text: string,
  keepBytes: number,
): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= keepBytes) return text;
  let start = buf.length - keepBytes;
  // Advance past continuation bytes so the tail starts on a char boundary.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}

export function enforceByteBudget(
  text: string,
  budgetBytes: number,
  marker: string,
): string {
  if (Buffer.byteLength(text, "utf8") <= budgetBytes) return text;
  const origLen = Buffer.byteLength(text, "utf8");
  // Keep head AND tail: errors in test/build/log output live at the end, so a
  // head-only cut drops exactly the lines that matter. 3/4 head, 1/4 tail.
  const headBytes = Math.floor((budgetBytes * 3) / 4);
  const tailBytes = budgetBytes - headBytes;
  const head = truncateAtUtf8Boundary(text, headBytes);
  const tail = truncateAtUtf8BoundaryStart(text, tailBytes);
  return `${head}\n⟦bp-truncated orig=${origLen}B⟧ ${marker}\n${tail}`;
}

export function bpHash(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

export function bpMarker(hash: string): string {
  return `⟦bp:${hash}⟧`;
}

// Reversible store + PostToolUse pipeline helpers.

export type BpMeta = {
  readonly sessionId: string | null;
  readonly toolName: string;
  readonly fromBytes: number;
  readonly toBytes: number;
};

export type BpResult = {
  readonly updatedText: string;
  readonly hash: string;
  readonly fromBytes: number;
  readonly toBytes: number;
};

export type BpHookResult = {
  readonly hookSpecificOutput: {
    readonly hookEventName: "PostToolUse";
    readonly updatedToolOutput: unknown;
  };
};

/**
 * Durably stash the original (pre-compression) text under
 * `<storeDir>/objects/<hash>` (write-once, exclusive-create to defend
 * against predictable-name/symlink races) and append one row to
 * `<storeDir>/index.jsonl`. Throws on write failure — the reversibility
 * invariant means a caller MUST NOT emit a marker whose object failed to
 * durably write.
 */
export function stashOriginal(
  content: string,
  cfg: BpConfig,
  meta: BpMeta,
): { hash: string; marker: string } {
  const hash = bpHash(content);
  const objectsDir = join(cfg.storeDir, "objects");
  mkdirSync(objectsDir, { recursive: true });

  const objPath = join(objectsDir, hash);
  if (!existsSync(objPath)) {
    try {
      writeFileSync(objPath, content, { encoding: "utf-8", flag: "wx" });
    } catch (err: any) {
      // Another concurrent writer won the race for the same content-addressed
      // object — that's fine, the content is identical by construction.
      if (err?.code !== "EEXIST") throw err;
    }
  }

  // NOTE: from_bytes/to_bytes are recorded as supplied by the caller, not
  // re-derived from `content` — this function only ever durably stashes the
  // pre-compression original, so it has no independent way to know the
  // post-compression size the caller is reporting. The single production
  // caller (compressToolOutput below) computes both values directly from
  // the same buffers it stashes, so the audit row is accurate in practice;
  // this is a caller-enforced invariant, not one this function verifies.
  const row = {
    ts: new Date().toISOString(),
    session_id: meta.sessionId ?? null,
    tool_name: meta.toolName,
    hash,
    from_bytes: meta.fromBytes,
    to_bytes: meta.toBytes,
  };
  appendFileSync(join(cfg.storeDir, "index.jsonl"), JSON.stringify(row) + "\n", "utf-8");

  return { hash, marker: bpMarker(hash) };
}

/**
 * Deterministic compression pipeline (order frozen): unrecognized shape /
 * exempt-or-disabled / already-marked / below-size-floor / would-not-shrink
 * all short-circuit to `null` (no modification, no store write). Otherwise
 * durably stashes the original and returns the compressed replacement.
 */
export function compressToolOutput(
  payload: { tool_name?: string; tool_response?: unknown; session_id?: string | null },
  cfg: BpConfig,
): BpResult | null {
  const text = extractResponseText(payload.tool_response);
  if (text === null) return null;

  const toolName = payload.tool_name ?? "";
  if (!shouldCompress(toolName, text, cfg)) return null;

  const hash = bpHash(text);
  const body = enforceByteBudget(
    tableifyJsonArray(text) ?? text,
    cfg.budgetBytes,
    bpMarker(hash),
  );
  const fromBytes = Buffer.byteLength(text, "utf8");
  // toBytes here is the compressed BODY only (pre-preamble) — it is what we
  // embed in the human/LLM-visible preamble text below. The preamble's own
  // bytes aren't counted because the preamble can't include its own final
  // size without a circular computation. The value actually persisted and
  // returned (finalToBytes, below) includes the preamble and is what's
  // authoritative for the store/index — the two numbers intentionally
  // differ by roughly the preamble's length.
  const toBytes = Buffer.byteLength(body, "utf8");
  const preamble = `${bpMarker(hash)} compressed ${fromBytes}B→${toBytes}B; full output: bp-retrieve ${hash}`;
  const updatedText = `${preamble}\n${body}`;
  const finalToBytes = Buffer.byteLength(updatedText, "utf8");

  if (finalToBytes >= fromBytes) return null;

  stashOriginal(text, cfg, {
    sessionId: payload.session_id ?? null,
    toolName,
    fromBytes,
    toBytes: finalToBytes,
  });

  return { updatedText, hash, fromBytes, toBytes: finalToBytes };
}

/**
 * Wrap a compressed result back into the shape of the original
 * `tool_response` payload: a plain string in → a plain string out; an
 * object carrying `stdout`/`content` in → the same object with only that
 * field replaced (all sibling keys/values preserved); a Read-shaped object
 * carrying text at `file.content` in → the same object with only
 * `file.content` replaced (siblings at both levels preserved).
 */
export function buildHookOutput(
  result: BpResult,
  originalResponse: unknown,
): BpHookResult {
  let updatedToolOutput: unknown = result.updatedText;

  if (
    originalResponse !== null &&
    typeof originalResponse === "object" &&
    !Array.isArray(originalResponse)
  ) {
    const obj = originalResponse as Record<string, unknown>;
    const match = firstStringField(obj, RESPONSE_TEXT_FIELDS);
    if (match) {
      updatedToolOutput = { ...obj, [match.key]: result.updatedText };
    } else if (nestedFileContent(obj) !== null) {
      const file = obj.file as Record<string, unknown>;
      updatedToolOutput = {
        ...obj,
        file: { ...file, content: result.updatedText },
      };
    }
  }

  return {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      updatedToolOutput,
    },
  };
}

/**
 * Strip system-reminder tags from each hook's stdout, scan the remaining
 * lines for JSON objects whose raw text contains `fieldToken`, and
 * JSON.parse each candidate line (skipping ones that don't parse). Returns
 * one entry per successfully parsed candidate line, in scan order, so
 * callers can fold them however their event type requires
 * (last-match-wins vs. merge).
 */
export function scanHookStdoutForJson(
  results: Array<{ name: string; stdout?: string }>,
  fieldToken: string,
): Array<{ resultName: string; parsed: any }> {
  const systemReminderRegex = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
  const matches: Array<{ resultName: string; parsed: any }> = [];

  for (const result of results) {
    if (!result.stdout) continue;
    const cleanStdout = result.stdout.replace(systemReminderRegex, "");
    for (const line of cleanStdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{") || !trimmed.includes(fieldToken)) continue;
      try {
        matches.push({ resultName: result.name, parsed: JSON.parse(trimmed) });
      } catch {
        // Not valid JSON — skip this line
      }
    }
  }

  return matches;
}

/**
 * Scan hook stdouts (built on scanHookStdoutForJson above) for a JSON
 * object carrying `hookSpecificOutput.updatedToolOutput`, and keep the
 * LAST match across all results.
 */
export function extractUpdatedToolOutput(
  results: Array<{ name: string; stdout?: string }>,
): unknown | undefined {
  let found: unknown | undefined = undefined;

  for (const { parsed } of scanHookStdoutForJson(results, "updatedToolOutput")) {
    if (parsed?.hookSpecificOutput && "updatedToolOutput" in parsed.hookSpecificOutput) {
      found = parsed.hookSpecificOutput.updatedToolOutput;
    }
  }

  return found;
}

// Reversible store reader (retrieve side).

const BP_HASH_RE = /^[0-9a-f]{16}$/;

/**
 * Read back the byte-identical original text previously written by
 * `stashOriginal`. `hash` is allowlist-validated against the exact shape
 * `bpHash` produces BEFORE it is joined into a filesystem path — a
 * malformed or path-traversal hash is rejected as not-found without ever
 * constructing a path outside `<cfg.storeDir>/objects/`.
 */
export function retrieveOriginal(hash: string, cfg: BpConfig): string {
  if (!BP_HASH_RE.test(hash)) {
    throw new Error(`E_BP_NOT_FOUND: ${hash}`);
  }

  const objectPath = join(cfg.storeDir, "objects", hash);
  if (!existsSync(objectPath)) {
    throw new Error(`E_BP_NOT_FOUND: ${hash}`);
  }

  try {
    return readFileSync(objectPath, "utf-8");
  } catch {
    throw new Error(`E_BP_NOT_FOUND: ${hash}`);
  }
}

/**
 * Parse a `"<a>:<b>"` 1-based inclusive line-range spec. Any deviation
 * (wrong field count, non-integer, `< 1`, or `a > b`) throws with the
 * stable `E_BP_BAD_RANGE: <spec>` contract.
 */
export function parseRangeSpec(spec: string): { a: number; b: number } {
  const fields = spec.split(":");
  if (fields.length !== 2) {
    throw new Error(`E_BP_BAD_RANGE: ${spec}`);
  }

  const [aRaw, bRaw] = fields;
  if (!/^[0-9]+$/.test(aRaw) || !/^[0-9]+$/.test(bRaw)) {
    throw new Error(`E_BP_BAD_RANGE: ${spec}`);
  }

  const a = Number(aRaw);
  const b = Number(bRaw);
  if (a < 1 || b < 1 || a > b) {
    throw new Error(`E_BP_BAD_RANGE: ${spec}`);
  }

  return { a, b };
}

/**
 * Slice `text` into 1-based inclusive lines `a..b` per `rangeSpec`. `b`
 * clamps to the last line; `a` beyond the last line yields an empty
 * string. Range-parse failures propagate unchanged.
 */
export function sliceRange(text: string, rangeSpec: string): string {
  const { a, b } = parseRangeSpec(rangeSpec);
  const lines = text.split("\n");
  return lines.slice(a - 1, b).join("\n");
}
