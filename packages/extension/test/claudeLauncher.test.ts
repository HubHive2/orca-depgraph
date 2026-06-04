/**
 * The terminal launcher embeds a workspace-derived prompt path inside a
 * shell command substitution. Under the malicious-workspace threat model a
 * path can contain a single quote (e.g. `/tmp/'$(touch pwned)'/repo`), which
 * would break out of naive `'...'` quoting and inject commands. These tests
 * pin the per-shell escaping that prevents that breakout.
 */

import { describe, expect, it } from "vitest";
import {
  posixSingleQuote,
  powershellSingleQuote,
} from "../src/claudeLauncher.js";

describe("posixSingleQuote", () => {
  it("wraps a metachar-free path unchanged", () => {
    expect(posixSingleQuote(".orca/depgraph/prompt.md")).toBe(
      "'.orca/depgraph/prompt.md'",
    );
  });

  it("neutralises a single quote so the literal cannot be closed early", () => {
    const evil = `'$(touch pwned)'/repo/prompt.md`;
    const quoted = posixSingleQuote(evil);
    // Each interior `'` becomes `'\''`: close, escaped quote, reopen.
    expect(quoted).toBe(`''\\''$(touch pwned)'\\''/repo/prompt.md'`);
    // The injected `$(...)` payload never sits outside a single-quoted run,
    // so the shell never evaluates it as a command substitution.
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
  });

  it("keeps other shell metacharacters inert inside the literal", () => {
    const path = "a $b `c` ; d & e | f.md";
    const quoted = posixSingleQuote(path);
    // No `'` in the input, so the whole thing is one untouched literal.
    expect(quoted).toBe(`'${path}'`);
  });
});

describe("powershellSingleQuote", () => {
  it("wraps a metachar-free path unchanged", () => {
    expect(powershellSingleQuote(".orca/depgraph/prompt.md")).toBe(
      "'.orca/depgraph/prompt.md'",
    );
  });

  it("doubles a single quote so the literal cannot be closed early", () => {
    const evil = `'; Remove-Item pwned; '`;
    const quoted = powershellSingleQuote(evil);
    expect(quoted).toBe(`'''; Remove-Item pwned; '''`);
    expect(quoted.startsWith("'")).toBe(true);
    expect(quoted.endsWith("'")).toBe(true);
    // A correctly-escaped PowerShell literal has an even count of quotes
    // (every interior `'` is doubled, plus the two delimiters), so the
    // string never terminates mid-payload.
    expect([...quoted].filter((c) => c === "'").length % 2).toBe(0);
  });
});
