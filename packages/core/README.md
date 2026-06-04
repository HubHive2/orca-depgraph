# orca-core

Multi-language dependency graph builder with diff visualization. The core
library and CLI for Orca.

## Install

```bash
npm i -D orca-core
```

## CLI

```bash
orca --config orca.config.json --base main --head HEAD --out ./out
```

See `orca --help` for full options.

## Programmatic API

```ts
import { buildBundle, writeBundle, loadConfig } from "orca-core";

const config = await loadConfig("./orca.config.json");
const bundle = await buildBundle({
  config,
  base: "main",
  head: "HEAD",
  cwd: process.cwd(),
});
await writeBundle(bundle, { outDir: "./out" });
```

## Adapters

Built-in adapters: `go`, `typescript`, `dart`, `python`. Add a custom adapter
by implementing `LanguageAdapter` and registering it via the config's
`adapters` field.

See [`./src/types.ts`](./src/types.ts) for the full interface.
