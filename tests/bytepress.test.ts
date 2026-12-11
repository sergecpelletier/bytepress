import { describe, test, expect } from "bun:test";
import { createHash } from "node:crypto";

// Import is deferred into each test body to isolate test setup and avoid
// import-time side-effects; this keeps failures scoped to assert-time with
// clear per-test errors rather than a single collect-time import failure.
async function loadLib() {
  return await import("../src/bytepress");
}

describe("bytepress lib compressor", () => {
  // AC1 — size gate
  test("AC1: shouldCompress false under minBytes, true over it", async () => {
    const { shouldCompress, loadBpConfig } = await loadLib();
    const cfg = loadBpConfig({});
    const small = "x".repeat(1024); // 1KB < 2048 default minBytes
    const big = "x".repeat(3 * 1024); // 3KB > 2048
    expect(shouldCompress("Bash", small, cfg)).toBe(false);
    expect(shouldCompress("Bash", big, cfg)).toBe(true);
  });

  // AC2 — exemption + env + unknown-shape
  test("AC2a: exempt tool (Task) never compresses", async () => {
    const { shouldCompress, loadBpConfig } = await loadLib();
    const cfg = loadBpConfig({});
    const big = "x".repeat(100 * 1024);
    expect(shouldCompress("Task", big, cfg)).toBe(false);
  });

  test("AC2b: BP_EXEMPT_TOOLS adds tool to exempt list", async () => {
    const { shouldCompress, loadBpConfig } = await loadLib();
    const cfg = loadBpConfig({ BP_EXEMPT_TOOLS: "mymcp" });
    const big = "x".repeat(100 * 1024);
    expect(shouldCompress("mymcp", big, cfg)).toBe(false);
  });

  test("AC2c: mcp__ prefixed tool names are always exempt", async () => {
    const { shouldCompress, loadBpConfig } = await loadLib();
    const cfg = loadBpConfig({});
    const big = "x".repeat(100 * 1024);
    expect(shouldCompress("mcp__anything", big, cfg)).toBe(false);
  });

  test("AC2d: extractResponseText handles recognized and unrecognized shapes", async () => {
    const { extractResponseText } = await loadLib();
    expect(extractResponseText(42)).toBeNull();
    expect(extractResponseText([1, 2, 3])).toBeNull();
    expect(extractResponseText({ foo: 1 })).toBeNull();
    expect(extractResponseText({ stdout: "hello" })).toBe("hello");
  });

  // AC2e-h — Claude Code Read-tool payload shape (text nested at file.content)
  test("AC2e: extractResponseText returns nested file.content for Read-shaped payload", async () => {
    const { extractResponseText } = await loadLib();
    const payload = {
      type: "text",
      file: {
        filePath: "/tmp/x.txt",
        content: "read file body",
        numLines: 1,
        startLine: 1,
        totalLines: 1,
      },
    };
    expect(extractResponseText(payload)).toBe("read file body");
  });

  test("AC2f: top-level stdout still takes precedence over nested file.content", async () => {
    const { extractResponseText } = await loadLib();
    const payload = {
      stdout: "top-level wins",
      file: { filePath: "/tmp/x.txt", content: "nested loses" },
    };
    expect(extractResponseText(payload)).toBe("top-level wins");
  });

  test("AC2g: compressToolOutput + buildHookOutput round-trip on Read-shaped payload", async () => {
    const { loadBpConfig, compressToolOutput, buildHookOutput } =
      await loadLib();
    const { mkdtempSync, realpathSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const storeDir = realpathSync(mkdtempSync(join(tmpdir(), "bp-test-")));
    const cfg = loadBpConfig({ BP_STORE_DIR: storeDir });

    // >2048-byte uniform JSON array of ≥3 flat objects so tableify fires.
    const rows = Array.from({ length: 40 }, (_, i) => ({
      id: i,
      name: `row-name-number-${i}-padded-out-to-be-much-longer-for-size`,
      active: i % 2 === 0,
    }));
    const content = JSON.stringify(rows);
    expect(Buffer.byteLength(content, "utf8")).toBeGreaterThan(2048);

    const payload = {
      type: "text",
      file: {
        filePath: "/tmp/big.json",
        content,
        numLines: 1,
        startLine: 1,
        totalLines: 1,
      },
    };
    const result = compressToolOutput(
      { tool_name: "Read", tool_response: payload, session_id: null },
      cfg,
    );
    expect(result).not.toBeNull();

    const hook = buildHookOutput(result!, payload);
    const out = hook.hookSpecificOutput.updatedToolOutput as any;
    expect(out.file.content.startsWith("⟦bp:")).toBe(true);
    // Siblings at both levels preserved.
    expect(out.type).toBe("text");
    expect(out.file.filePath).toBe("/tmp/big.json");
    expect(out.file.numLines).toBe(1);
  });

  test("AC2h: non-object file field is not extracted", async () => {
    const { extractResponseText } = await loadLib();
    expect(extractResponseText({ file: "not-an-object" })).toBeNull();
  });

  // AC3 — table-ification positive
  test("AC3: tableifyJsonArray produces smaller table preserving scalars", async () => {
    const { tableifyJsonArray } = await loadLib();
    const rows = Array.from({ length: 5 }, (_, i) => ({
      id: i,
      name: `item-name-number-${i}-padded-to-be-longer-for-size`,
      active: i % 2 === 0,
    }));
    // pad to ensure >2048 bytes total
    const text = JSON.stringify(rows) + " ".repeat(2048);
    const result = tableifyJsonArray(text);
    expect(result).not.toBeNull();
    expect(result!.startsWith("⟦bp-table cols=")).toBe(true);
    expect(result!.startsWith("⟦bp-table cols=id,name,active")).toBe(true);
    const dataLines = result!.split("\n").slice(1);
    expect(dataLines.length).toBe(5);
    for (const row of rows) {
      expect(result).toContain(String(row.id));
      expect(result).toContain(row.name);
      expect(result).toContain(String(row.active));
    }
    expect(Buffer.byteLength(result!, "utf8")).toBeLessThan(
      Buffer.byteLength(text, "utf8"),
    );
  });

  // AC4 — table-ification negative
  test("AC4: tableifyJsonArray null for non-uniform / under-3-row arrays", async () => {
    const { tableifyJsonArray, isUniformObjectArray } = await loadLib();
    const nonUniform = [{ a: 1, b: 2 }, { a: 1, b: 2 }, { a: 1 }];
    const under3 = [{ a: 1, b: 2 }, { a: 3, b: 4 }];
    expect(tableifyJsonArray(JSON.stringify(nonUniform))).toBeNull();
    expect(isUniformObjectArray(nonUniform)).toBe(false);
    expect(tableifyJsonArray(JSON.stringify(under3))).toBeNull();
    expect(isUniformObjectArray(under3)).toBe(false);
  });

  // AC5 — byte-budget backstop + UTF-8 boundary
  test("AC5: enforceByteBudget respects cap, no replacement char, has marker", async () => {
    const { enforceByteBudget, truncateAtUtf8Boundary, bpHash, bpMarker } =
      await loadLib();
    const unit = "絵文字🙂"; // 絵文字🙂
    let text = unit;
    while (Buffer.byteLength(text, "utf8") < 100 * 1024) {
      text += unit;
    }
    const marker = bpMarker(bpHash(text));
    const out = enforceByteBudget(text, 4096, marker);
    const origLen = Buffer.byteLength(text, "utf8");
    const suffix = `\n⟦bp-truncated orig=${origLen}B⟧ ${marker}`;
    const bound = 4096 + Buffer.byteLength(suffix, "utf8");
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(bound);
    expect(out.includes("�")).toBe(false);
    expect(out.includes("⟦bp-truncated")).toBe(true);
    expect(out.includes(marker)).toBe(true);

    const boundaryPrefix = truncateAtUtf8Boundary(text, 5);
    expect(boundaryPrefix.includes("�")).toBe(false);
  });

  // AC7a (AC6 in acceptance list) — idempotence guard
  test("AC7a: shouldCompress false when text already carries bp marker", async () => {
    const { shouldCompress, loadBpConfig, bpMarker } = await loadLib();
    const cfg = loadBpConfig({});
    const marked = bpMarker("deadbeef") + " " + "x".repeat(4000);
    const unmarked = "x".repeat(4000 + 20); // same-ish size, no marker
    expect(shouldCompress("Bash", marked, cfg)).toBe(false);
    expect(shouldCompress("Bash", unmarked, cfg)).toBe(true);
  });

  // AC7 (AC8 in numbered list) — never inflate at primitive level
  test("AC7: enforceByteBudget/tableifyJsonArray never inflate incompressible input", async () => {
    const { enforceByteBudget, tableifyJsonArray, bpMarker, bpHash } =
      await loadLib();
    const incompressible = Array.from({ length: 2500 }, (_, i) =>
      String.fromCharCode(33 + ((i * 37) % 90)),
    ).join("");
    const marker = bpMarker(bpHash(incompressible));
    const budgeted = enforceByteBudget(incompressible, 32768, marker);
    expect(budgeted).toBe(incompressible);

    const nonJsonText = Array.from({ length: 2500 }, (_, i) =>
      String.fromCharCode(65 + ((i * 53) % 26)),
    ).join("");
    expect(tableifyJsonArray(nonJsonText)).toBeNull();
  });

  // AC8 — kill switch + hashing/marker
  test("AC8: kill-switch disables compression, bpHash/bpMarker are correct", async () => {
    const { loadBpConfig, shouldCompress, bpHash, bpMarker } = await loadLib();
    const cfg = loadBpConfig({ BYTEPRESS: "0" });
    expect(cfg.enabled).toBe(false);
    const big = "x".repeat(5000);
    expect(shouldCompress("Bash", big, cfg)).toBe(false);

    const hash = bpHash("abc");
    const expectedFull = createHash("sha256").update("abc").digest("hex");
    expect(hash).toBe(expectedFull.slice(0, 16));
    expect(/^[0-9a-f]{16}$/.test(hash)).toBe(true);

    expect(bpMarker("abcdef0123456789")).toBe("⟦bp:abcdef0123456789⟧");
  });

  // D1 — Devin CLI tool_response shape: {success, output, error}
  test("D1: extractResponseText reads Devin output field", async () => {
    const { extractResponseText } = await loadLib();
    const resp = { success: true, output: "devin output text", error: null };
    expect(extractResponseText(resp)).toBe("devin output text");
  });

  test("D2: buildHookOutput replaces only output, preserves success/error", async () => {
    const { loadBpConfig, compressToolOutput, buildHookOutput } =
      await loadLib();
    const { mkdtempSync, realpathSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const storeDir = realpathSync(mkdtempSync(join(tmpdir(), "bp-test-")));
    const cfg = loadBpConfig({ BP_STORE_DIR: storeDir });

    // Must exceed the 32KB budget — a small output fails the never-inflate
    // check (the preamble alone would make it larger) and returns null.
    const resp = { success: true, output: "x".repeat(40 * 1024), error: null };
    const result = compressToolOutput(
      { tool_name: "exec", tool_response: resp, session_id: null },
      cfg,
    );
    expect(result).not.toBeNull();
    const hook = buildHookOutput(result!, resp);
    const out = hook.hookSpecificOutput.updatedToolOutput as any;
    expect(out.output.startsWith("⟦bp:")).toBe(true);
    expect(out.success).toBe(true);
    expect(out.error).toBeNull();
  });

  // D3 — Devin tool names exempt
  test("D3: Devin tool names are exempt", async () => {
    const { shouldCompress, loadBpConfig } = await loadLib();
    const cfg = loadBpConfig({});
    const big = "x".repeat(100 * 1024);
    expect(shouldCompress("todo_write", big, cfg)).toBe(false);
    expect(shouldCompress("ask_user_question", big, cfg)).toBe(false);
    expect(shouldCompress("mcp_call_tool", big, cfg)).toBe(false);
    expect(shouldCompress("exec", big, cfg)).toBe(true);
  });

  // D4 — budget keeps the tail: error-at-bottom stays visible
  test("D4: enforceByteBudget preserves tail content", async () => {
    const { enforceByteBudget, bpHash, bpMarker } = await loadLib();
    const head = "HEAD-" + "h".repeat(5000);
    const middle = "m".repeat(100 * 1024);
    const tail = "n".repeat(5000) + "-TAIL-ERROR: boom";
    const text = head + middle + tail;
    const marker = bpMarker(bpHash(text));
    const out = enforceByteBudget(text, 8192, marker);
    expect(out.startsWith("HEAD-")).toBe(true);
    expect(out.endsWith("-TAIL-ERROR: boom")).toBe(true);
    expect(out.includes("⟦bp-truncated")).toBe(true);
    expect(out.includes("�")).toBe(false);
  });
});
