#!/usr/bin/env bun
// bp-retrieve CLI: entry point only (imports + call sites). Helper logic
// lives in ../src/bytepress.ts.
//
// Usage: bp-retrieve <hash> [--range a:b]

import { loadBpConfig, retrieveOriginal, sliceRange } from "../src/bytepress";

const USAGE = "usage: bp-retrieve <hash> [--range a:b]\n";

function parseArgv(argv: string[]): {
  hash: string | null;
  range: string | null;
  help: boolean;
} {
  let hash: string | null = null;
  let range: string | null = null;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--range") {
      range = argv[i + 1] ?? null;
      i++;
    } else if (arg.startsWith("--range=")) {
      range = arg.slice("--range=".length);
    } else if (hash === null) {
      hash = arg;
    }
  }

  return { hash, range, help };
}

function main(): void {
  const { hash, range, help } = parseArgv(process.argv.slice(2));

  if (help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  if (!hash) {
    process.stderr.write(USAGE);
    process.exit(1);
  }

  try {
    const cfg = loadBpConfig(process.env);
    let text = retrieveOriginal(hash, cfg);
    if (range !== null) {
      text = sliceRange(text, range);
    }
    process.stdout.write(text);
    process.exit(0);
  } catch (err: any) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}

main();
