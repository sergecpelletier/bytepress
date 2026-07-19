# BytePress

Reversible, deterministic compression for oversized tool output in Claude Code hooks. Big outputs get squeezed before they reach the model; the byte-identical original stays on disk, one command away.

## The problem

Agent sessions die by tool output. A `package-lock.json` read, a 200KB test log, a `--json` dump from `gh`: each one lands in the context window at full size, and the model pays for every byte on every turn after that. Truncating is lossy: the one line you needed tends to be in the part that got cut. Summarizing with a model costs tokens to save tokens, and you can't trust the summary when it matters.

BytePress takes a third route: compress with plain code, keep the original.

## How it works

A PostToolUse hook runs `compressToolOutput` on every tool result:

1. **Gate.** Output below 2KB, exempt tools, MCP tools, and already-compressed text pass through untouched. Kill switch: `BYTEPRESS=0`.
2. **Tableify.** A uniform JSON array of flat objects (the shape of `gh --json`, file listings, API pages) becomes a header plus TSV rows: same data, none of the repeated keys, braces, or indentation.
3. **Budget.** A 32KB byte budget caps whatever remains, cut at a UTF-8 boundary, with a marker recording the original size.
4. **Stash.** Before any replacement happens, the original goes byte-for-byte into a content-addressed store keyed by SHA-256. The compressed text opens with `⟦bp:<hash>⟧`, so the model can see the compression happened and knows how to ask for the rest.

Recovery is one command:

```
bp-retrieve 3f9c2d1a8e4b7c60            # full original to stdout
bp-retrieve 3f9c2d1a8e4b7c60 --range 4000:8000
```

Two invariants hold everywhere. **Never inflate:** if compression wouldn't shrink the output, BytePress writes nothing and replaces nothing. **Fail open:** on any error in the hook (malformed payload, unwritable store) Claude Code keeps the original output byte-identical. The worst case is always "nothing happened."

No model calls, no prompt overhead, no dependencies. The whole thing is one TypeScript file on `node:crypto`, `node:fs`, `node:path`.

## Numbers

Measured on representative fixtures (bytes in → bytes the model sees):

| input | before | after | saved |
|---|---|---|---|
| `gh pr list --json`, 120 rows, pretty-printed | 40,362 | 20,393 | 49.5% |
| same, compact JSON | 33,161 | 20,393 | 38.5% |
| file listing as JSON, 300 entries | 38,592 | 18,327 | 52.5% |
| 200KB test-run log | 201,600 | 32,923 | 83.7% |
| `package-lock.json`, 800 packages | 229,089 | 32,923 | 85.6% |
| 1KB output | 900 | — | untouched |

Read the table for what it is: structured JSON shrinks 40–50% with zero information loss (tableify is a pure re-encoding). The 84–86% rows are the byte budget doing its job on outputs no model needs in full, and unlike a plain truncation, the cut half is retrievable by hash.

## Install

```
bun add bytepress        # or: npm install bytepress
```

Wire the hook in `.claude/settings.json`:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "*",
        "hooks": [{ "type": "command", "command": "bun /path/to/examples/posttooluse-hook.ts" }]
      }
    ]
  }
}
```

`examples/posttooluse-hook.ts` is a complete working hook (~40 lines): read the payload from stdin, call `compressToolOutput`, emit `hookSpecificOutput.updatedToolOutput`. Copy it, point the settings entry at it, done.

## Configuration

Everything is env vars with safe defaults:

| var | default | meaning |
|---|---|---|
| `BP_MIN_BYTES` | 2048 | compress nothing smaller |
| `BP_BUDGET_BYTES` | 32768 | hard cap on what the model sees |
| `BP_STORE_DIR` | `.bytepress` | content-addressed store for originals |
| `BP_EXEMPT_TOOLS` | — | comma-separated tools to never touch |
| `BYTEPRESS` | — | set to `0` to switch the whole thing off |

## vs. caveman and friends

[caveman](https://github.com/juliusbrussee/caveman) attacks the same bill from the prompt side: instruct the model to talk like a caveman and output tokens drop ~65%. It works, the numbers are real, and 85K stars say people care about this problem. The trade-offs are different in kind, not degree:

| | caveman | BytePress |
|---|---|---|
| what it compresses | model *output* (its own prose) | tool *output* entering context |
| mechanism | prompt skill — the model does the compressing | deterministic code — no model involved |
| lossy? | yes, by design | tableify is lossless; budget cuts are recoverable by hash |
| overhead | ~1–1.5K input tokens per turn for the skill itself | zero prompt tokens; microseconds of CPU |
| failure mode | model drifts out of caveman-speak | fail-open — original passes through untouched |

They compose. Caveman shrinks what the model says; BytePress shrinks what the model reads. Semantic approaches like [caveman-compression](https://github.com/wilpel/caveman-compression) (strip predictable grammar, keep the surprising words) sit in between: better ratios than re-encoding, but a model or NLP pass in the loop and no way back to the original. BytePress stays on the boring end of that spectrum on purpose: the compression a hook can do in a subprocess, as plain code, with a receipt.

## Credit

The idea — squeeze tool output in a hook, keep it reversible — comes from TokenJuice in [tinyhumansai/openhuman](https://github.com/tinyhumansai/openhuman). None of their code is used here (openhuman is GPL-3.0; this is a clean-room implementation, MIT), but the pattern is theirs and it's a good one.

## See also

[ByteDigger](https://github.com/guy-lifshitz/bytedigger) — a software factory that drives the whole SDLC through deterministic checks. BytePress is the same philosophy applied to one narrow problem: the cheapest layer that can do the job is code, not a model.

## License

MIT
