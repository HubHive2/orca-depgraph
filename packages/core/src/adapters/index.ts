import type { LanguageAdapter } from "../types.js";
import { GoAdapter } from "./go.js";
import { TypeScriptAdapter } from "./typescript.js";
import { DartAdapter } from "./dart.js";
import { PythonAdapter } from "./python.js";

const registry = new Map<string, LanguageAdapter>();

function register(adapter: LanguageAdapter): void {
  registry.set(adapter.id, adapter);
}

register(new GoAdapter());
register(new TypeScriptAdapter());
register(new DartAdapter());
register(new PythonAdapter());

export function getAdapter(id: string): LanguageAdapter {
  const a = registry.get(id);
  if (!a) {
    throw new Error(
      `Unknown language adapter "${id}". Built-in adapters: ${[...registry.keys()].join(", ")}.`,
    );
  }
  return a;
}

export function registerAdapter(adapter: LanguageAdapter): void {
  registry.set(adapter.id, adapter);
}

export function builtinAdapters(): string[] {
  return [...registry.keys()];
}

export { GoAdapter, TypeScriptAdapter, DartAdapter, PythonAdapter };
