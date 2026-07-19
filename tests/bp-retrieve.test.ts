// bp-retrieve CLI + retrieveOriginal/parseRangeSpec/sliceRange tests.
//
// Lib imports are deferred into each test body (dynamic import) so failures
// surface at assert-time, never at module-collection time. The CLI is
// invoked via Bun.spawnSync subprocess spawn.

import { describe, test, expect } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "fs";
import { join, resolve } from "path";
import { tmpdir } from "os";

async function loadLib() {
  return await import("../src/bytepress");
}

function mkTmp(prefix: string): string {
  // realpathSync: on macOS mkdtempSync returns a /var/folders symlinked path
  // that breaks subprocess-cwd equality checks.
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

const PKG_ROOT = resolve(import.meta.dir, "..");
const CLI_PATH = join(PKG_ROOT, "bin", "bp-retrieve.ts");

function buildFullEnv(env: Record<string, string | undefined>): Record<string, string> {
  const fullEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, ...env })) {
    if (v !== undefined) fullEnv[k] = v;
  }
  return fullEnv;
}

function runCli(
  args: string[],
  env: Record<string, string | undefined>,
): { exitCode: number | null; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["bun", "run", CLI_PATH, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: buildFullEnv(env),
  });
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

describe("bp-retrieve — retrieveOriginal/parseRangeSpec/sliceRange + CLI", () => {
  // AC1 — round-trip full retrieve
  test("AC1: retrieveOriginal returns content byte-identical to what stashOriginal wrote", async () => {
    const { stashOriginal, retrieveOriginal, loadBpConfig } = await loadLib();
    expect(typeof retrieveOriginal).toBe("function");

    const tmp = mkTmp("bp-ac1-");
    const cfg = loadBpConfig({ BP_STORE_DIR: tmp });
    const orig = "line one\nline two\nline three with unicode: café ✅\n";
    const { hash } = stashOriginal(orig, cfg, {
      sessionId: "s1",
      toolName: "Bash",
      fromBytes: Buffer.byteLength(orig, "utf8"),
      toBytes: 10,
    });

    expect(retrieveOriginal(hash, cfg)).toBe(orig);

    rmSync(tmp, { recursive: true, force: true });
  });

  // AC2 — unknown hash throws E_BP_NOT_FOUND
  test("AC2: retrieveOriginal throws E_BP_NOT_FOUND for a well-formed but absent hash", async () => {
    const { retrieveOriginal, loadBpConfig } = await loadLib();

    const tmp = mkTmp("bp-ac2-");
    const cfg = loadBpConfig({ BP_STORE_DIR: tmp });

    expect(() => retrieveOriginal("0123456789abcdef", cfg)).toThrow(
      /^E_BP_NOT_FOUND: 0123456789abcdef/,
    );

    rmSync(tmp, { recursive: true, force: true });
  });

  // AC3 — path-traversal hash rejected as not-found, no traversal read
  test("AC3: retrieveOriginal rejects a path-traversal hash as E_BP_NOT_FOUND without reading outside storeDir", async () => {
    const { retrieveOriginal, loadBpConfig } = await loadLib();

    const tmp = mkTmp("bp-ac3-");
    const cfg = loadBpConfig({ BP_STORE_DIR: tmp });

    let thrownMessage = "";
    try {
      retrieveOriginal("../../../../etc/passwd", cfg);
      throw new Error("expected retrieveOriginal to throw");
    } catch (err: any) {
      thrownMessage = err.message;
    }
    expect(thrownMessage).toMatch(/^E_BP_NOT_FOUND:/);
    expect(thrownMessage).not.toContain("root:");

    rmSync(tmp, { recursive: true, force: true });
  });

  // AC4 — parseRangeSpec valid
  test("AC4: parseRangeSpec('2:3') returns { a: 2, b: 3 }", async () => {
    const { parseRangeSpec } = await loadLib();
    expect(typeof parseRangeSpec).toBe("function");
    expect(parseRangeSpec("2:3")).toEqual({ a: 2, b: 3 });
  });

  // AC5 — parseRangeSpec invalid -> E_BP_BAD_RANGE, each offending case
  test("AC5: parseRangeSpec throws E_BP_BAD_RANGE for each malformed spec", async () => {
    const { parseRangeSpec } = await loadLib();
    const badSpecs = ["3:2", "0:3", "1", "abc", "1:2:3", ""];
    for (const spec of badSpecs) {
      expect(() => parseRangeSpec(spec)).toThrow(
        new RegExp(`^E_BP_BAD_RANGE: ${spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
      );
    }
  });

  // AC6 — sliceRange inclusive 1-based lines; inverted spec propagates
  test("AC6: sliceRange returns inclusive 1-based lines and propagates E_BP_BAD_RANGE on an inverted spec", async () => {
    const { sliceRange } = await loadLib();
    expect(typeof sliceRange).toBe("function");
    const text = "l1\nl2\nl3\nl4";
    expect(sliceRange(text, "2:3")).toBe("l2\nl3");
    expect(() => sliceRange(text, "3:2")).toThrow(/^E_BP_BAD_RANGE:/);
  });

  // AC7 — CLI full retrieve (e2e side-effect)
  test("AC7: CLI with just a hash prints the byte-identical original to stdout and exits 0", async () => {
    const { stashOriginal, loadBpConfig } = await loadLib();

    const tmp = mkTmp("bp-ac7-");
    const cfg = loadBpConfig({ BP_STORE_DIR: tmp });
    const orig = "hello from the reversible store\nsecond line\n";
    const { hash } = stashOriginal(orig, cfg, {
      sessionId: null,
      toolName: "Bash",
      fromBytes: Buffer.byteLength(orig, "utf8"),
      toBytes: 5,
    });

    const res = runCli([hash], { BP_STORE_DIR: tmp });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe(orig);

    rmSync(tmp, { recursive: true, force: true });
  });

  // AC8 — CLI --range and error codes (e2e)
  test("AC8: CLI --range slices lines; unknown hash -> E_BP_NOT_FOUND; inverted range -> E_BP_BAD_RANGE", async () => {
    const { stashOriginal, loadBpConfig } = await loadLib();

    const tmp = mkTmp("bp-ac8-");
    const cfg = loadBpConfig({ BP_STORE_DIR: tmp });
    const orig = "l1\nl2\nl3\nl4";
    const { hash } = stashOriginal(orig, cfg, {
      sessionId: null,
      toolName: "Bash",
      fromBytes: Buffer.byteLength(orig, "utf8"),
      toBytes: 5,
    });

    const rangeRes = runCli([hash, "--range", "2:3"], { BP_STORE_DIR: tmp });
    expect(rangeRes.exitCode).toBe(0);
    expect(rangeRes.stdout).toBe("l2\nl3");

    const notFoundRes = runCli(["0123456789abcdef"], { BP_STORE_DIR: tmp });
    expect(notFoundRes.exitCode).toBe(1);
    expect(notFoundRes.stderr).toMatch(/E_BP_NOT_FOUND/);

    const badRangeRes = runCli([hash, "--range", "3:2"], { BP_STORE_DIR: tmp });
    expect(badRangeRes.exitCode).toBe(1);
    expect(badRangeRes.stderr).toMatch(/E_BP_BAD_RANGE/);

    rmSync(tmp, { recursive: true, force: true });
  });

  // AC9 — missing hash arg -> usage error, exit 1
  test("AC9: CLI with no positional hash arg exits 1 with a non-empty stderr usage line", async () => {
    const tmp = mkTmp("bp-ac9-");

    const res = runCli([], { BP_STORE_DIR: tmp });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.length).toBeGreaterThan(0);

    rmSync(tmp, { recursive: true, force: true });
  });
});
