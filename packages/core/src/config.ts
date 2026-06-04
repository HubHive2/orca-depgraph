import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  ClientRouteConfig,
  FeatureRoot,
  GroupConfig,
  OrcaConfig,
  RoutesConfig,
  ServerRouteConfig,
  SubtreeConfig,
} from "./types.js";

export class ConfigError extends Error {
  constructor(message: string) {
    super(`orca.config: ${message}`);
    this.name = "ConfigError";
  }
}

export async function loadConfig(path: string): Promise<OrcaConfig> {
  const abs = resolve(path);
  let raw: string;
  try {
    raw = await readFile(abs, "utf8");
  } catch (err) {
    throw new ConfigError(`unable to read ${abs}: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ConfigError(`invalid JSON at ${abs}: ${(err as Error).message}`);
  }

  return validateConfig(parsed);
}

export function validateConfig(input: unknown): OrcaConfig {
  if (!isObject(input)) throw new ConfigError("root must be an object");
  const obj = input;

  const subtrees = obj["subtrees"];
  if (!Array.isArray(subtrees) || subtrees.length === 0) {
    throw new ConfigError("`subtrees` must be a non-empty array");
  }

  const validatedSubtrees: SubtreeConfig[] = subtrees.map((sub, i) =>
    validateSubtree(sub, i),
  );

  const flow = obj["flow"];
  if (flow !== undefined) validateFlow(flow, validatedSubtrees);

  const routes = obj["routes"];
  if (routes !== undefined) validateRoutes(routes, validatedSubtrees);

  const features = obj["features"];
  if (features !== undefined && !isObject(features)) {
    throw new ConfigError("`features` must be an object");
  }
  if (isObject(features)) {
    const pat = features["pattern"];
    if (pat !== undefined) {
      const okPattern =
        typeof pat === "string" ||
        (Array.isArray(pat) && pat.length > 0 && pat.every((p) => typeof p === "string"));
      if (!okPattern) {
        throw new ConfigError(
          "`features.pattern` must be a string or non-empty array of strings",
        );
      }
    }
    const explicit = features["explicit"];
    if (explicit !== undefined) {
      if (!Array.isArray(explicit)) {
        throw new ConfigError("`features.explicit` must be an array");
      }
      const seen = new Set<string>();
      for (const [i, entry] of explicit.entries()) {
        if (!isObject(entry)) {
          throw new ConfigError(`features.explicit[${i}] must be an object`);
        }
        const name = entry["name"];
        if (typeof name !== "string" || !name) {
          throw new ConfigError(
            `features.explicit[${i}].name must be a non-empty string`,
          );
        }
        if (seen.has(name)) {
          throw new ConfigError(
            `features.explicit has duplicate feature "${name}" — merge their patterns into one entry`,
          );
        }
        seen.add(name);
        const patterns = entry["patterns"];
        if (
          !Array.isArray(patterns) ||
          patterns.length === 0 ||
          !patterns.every((p) => typeof p === "string" && p.length > 0)
        ) {
          throw new ConfigError(
            `features.explicit[${i}] ("${name}").patterns must be a non-empty array of non-empty regex strings`,
          );
        }
        for (const [pi, p] of (patterns as string[]).entries()) {
          try {
            new RegExp(p);
          } catch (err) {
            throw new ConfigError(
              `features.explicit[${i}] ("${name}").patterns[${pi}] is not a valid regex: ${(err as Error).message}`,
            );
          }
        }
      }
    }
  }

  return {
    version: (obj["version"] as 1 | undefined) ?? 1,
    subtrees: validatedSubtrees,
    flow: flow as OrcaConfig["flow"],
    routes: routes as OrcaConfig["routes"],
    features: features as OrcaConfig["features"],
    globalExcludeDirs: asStringArray(obj["globalExcludeDirs"]),
  };
}

function validateSubtree(input: unknown, index: number): SubtreeConfig {
  if (!isObject(input)) {
    throw new ConfigError(`subtree #${index} must be an object`);
  }
  const obj = input;

  const name = obj["name"];
  if (typeof name !== "string" || !name)
    throw new ConfigError(`subtree #${index} missing string \`name\``);

  const language = obj["language"];
  if (typeof language !== "string" || !language)
    throw new ConfigError(`subtree "${name}" missing string \`language\``);

  const subpath = obj["subpath"];
  if (typeof subpath !== "string" || !subpath)
    throw new ConfigError(`subtree "${name}" missing string \`subpath\``);

  return {
    name,
    language,
    subpath: subpath.replace(/\\/g, "/").replace(/\/+$/, ""),
    extensions: asStringArray(obj["extensions"]),
    excludeDirs: asStringArray(obj["excludeDirs"]),
    excludePatterns: asStringArray(obj["excludePatterns"]),
    generatedPatterns: asStringArray(obj["generatedPatterns"]),
    pathAliases: asAliasArray(obj["pathAliases"], name),
    moduleId: typeof obj["moduleId"] === "string" ? obj["moduleId"] : undefined,
    includeTests:
      typeof obj["includeTests"] === "boolean" ? obj["includeTests"] : true,
    testPaths: asTestPaths(obj["testPaths"], name),
    groups: asGroupArray(obj["groups"], name),
    featureRoots: asFeatureRoots(obj["featureRoots"], name),
    options: isObject(obj["options"]) ? obj["options"] : undefined,
  };
}

function asFeatureRoots(v: unknown, subtreeName: string): FeatureRoot[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) {
    throw new ConfigError(`subtree "${subtreeName}".featureRoots must be an array`);
  }
  return v.map((entry, i) => {
    if (!isObject(entry)) {
      throw new ConfigError(
        `subtree "${subtreeName}".featureRoots[${i}] must be an object`,
      );
    }
    const path = entry["path"];
    if (typeof path !== "string" || !path) {
      throw new ConfigError(
        `subtree "${subtreeName}".featureRoots[${i}].path must be a non-empty string`,
      );
    }
    const style = entry["style"];
    if (style !== "feature-first" && style !== "elemental") {
      throw new ConfigError(
        `subtree "${subtreeName}".featureRoots[${i}].style must be "feature-first" or "elemental"`,
      );
    }
    const filenamePattern = entry["filenamePattern"];
    if (style === "elemental") {
      if (typeof filenamePattern !== "string" || !filenamePattern) {
        throw new ConfigError(
          `subtree "${subtreeName}".featureRoots[${i}] (elemental) requires a filenamePattern with one capture group`,
        );
      }
      try {
        new RegExp(filenamePattern);
      } catch (err) {
        throw new ConfigError(
          `subtree "${subtreeName}".featureRoots[${i}].filenamePattern is not a valid regex: ${(err as Error).message}`,
        );
      }
    }
    const layer = entry["layer"];
    const out: FeatureRoot = {
      path: path.replace(/\\/g, "/").replace(/\/+$/, ""),
      style,
    };
    if (typeof filenamePattern === "string" && filenamePattern.length > 0) {
      out.filenamePattern = filenamePattern;
    }
    if (typeof layer === "string" && layer.length > 0) {
      out.layer = layer;
    }
    return out;
  });
}

function asGroupArray(v: unknown, subtreeName: string): GroupConfig[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) {
    throw new ConfigError(`subtree "${subtreeName}".groups must be an array`);
  }
  return v.map((entry, i) => {
    if (!isObject(entry)) {
      throw new ConfigError(
        `subtree "${subtreeName}".groups[${i}] must be an object`,
      );
    }
    const name = entry["name"];
    if (typeof name !== "string" || !name) {
      throw new ConfigError(
        `subtree "${subtreeName}".groups[${i}].name must be a non-empty string`,
      );
    }
    const prefix = entry["prefix"];
    const pattern = entry["pattern"];
    const hasPrefix = typeof prefix === "string" && prefix.length > 0;
    const hasPattern = typeof pattern === "string" && pattern.length > 0;
    if (hasPrefix === hasPattern) {
      throw new ConfigError(
        `subtree "${subtreeName}".groups[${i}] ("${name}") must set exactly one of \`prefix\` or \`pattern\``,
      );
    }
    const color = entry["color"];
    const out: GroupConfig = { name };
    if (hasPrefix) out.prefix = prefix as string;
    if (hasPattern) out.pattern = pattern as string;
    if (typeof color === "string" && color.length > 0) out.color = color;
    return out;
  });
}

function validateFlow(input: unknown, subtrees: SubtreeConfig[]): void {
  if (!isObject(input)) throw new ConfigError("`flow` must be an object");
  const server = input["serverSubtree"];
  if (typeof server !== "string")
    throw new ConfigError("`flow.serverSubtree` must be a string");
  if (!subtrees.some((s) => s.name === server)) {
    throw new ConfigError(
      `\`flow.serverSubtree\` "${server}" not found in subtrees`,
    );
  }
  const layers = input["layers"];
  if (!Array.isArray(layers) || layers.length === 0) {
    throw new ConfigError("`flow.layers` must be a non-empty array");
  }
  for (const [i, layer] of layers.entries()) {
    if (!isObject(layer)) throw new ConfigError(`flow.layers[${i}] must be an object`);
    if (typeof layer["name"] !== "string")
      throw new ConfigError(`flow.layers[${i}].name must be a string`);
    if (typeof layer["match"] !== "string")
      throw new ConfigError(`flow.layers[${i}].match must be a regex string`);
  }
}

function validateRoutes(input: unknown, subtrees: SubtreeConfig[]): RoutesConfig {
  if (!isObject(input)) throw new ConfigError("`routes` must be an object");
  const subtreeNames = new Set(subtrees.map((s) => s.name));

  const server = input["server"];
  if (!isObject(server)) {
    throw new ConfigError("`routes.server` must be an object");
  }
  const validatedServer = validateServer(server, subtreeNames);

  const clients = input["clients"];
  if (!Array.isArray(clients) || clients.length === 0) {
    throw new ConfigError("`routes.clients` must be a non-empty array");
  }
  const validatedClients = clients.map((c, i) => validateClient(c, i, subtreeNames));

  return { server: validatedServer, clients: validatedClients };
}

function validateServer(
  obj: Record<string, unknown>,
  subtreeNames: Set<string>,
): ServerRouteConfig {
  const subtree = obj["subtree"];
  if (typeof subtree !== "string" || !subtreeNames.has(subtree)) {
    throw new ConfigError(
      `\`routes.server.subtree\` must name a configured subtree`,
    );
  }
  const routeFilePattern = requireRegex(obj["routeFilePattern"], "routes.server.routeFilePattern");
  const routePattern = requireRegex(obj["routePattern"], "routes.server.routePattern");

  const out: ServerRouteConfig = { subtree, routeFilePattern, routePattern };

  const scanPrefix = obj["scanPrefix"];
  if (scanPrefix !== undefined) {
    if (typeof scanPrefix !== "string") {
      throw new ConfigError("`routes.server.scanPrefix` must be a string");
    }
    out.scanPrefix = scanPrefix.replace(/\\/g, "/").replace(/\/+$/, "");
  }

  const mounts = obj["mounts"];
  if (mounts !== undefined) {
    if (!isObject(mounts)) {
      throw new ConfigError("`routes.server.mounts` must be an object");
    }
    const mountFilePattern = requireRegex(
      mounts["mountFilePattern"],
      "routes.server.mounts.mountFilePattern",
    );
    const mountPattern = requireRegex(
      mounts["mountPattern"],
      "routes.server.mounts.mountPattern",
    );
    const routeKeyPattern = requireRegex(
      mounts["routeKeyPattern"],
      "routes.server.mounts.routeKeyPattern",
    );
    out.mounts = { mountFilePattern, mountPattern, routeKeyPattern };

    const dispatch = mounts["dispatch"];
    if (dispatch !== undefined) {
      if (!isObject(dispatch)) {
        throw new ConfigError("`routes.server.mounts.dispatch` must be an object");
      }
      out.mounts.dispatch = {
        filePattern: requireRegex(
          dispatch["filePattern"],
          "routes.server.mounts.dispatch.filePattern",
        ),
        pattern: requireRegex(
          dispatch["pattern"],
          "routes.server.mounts.dispatch.pattern",
        ),
      };
    }
  }

  return out;
}

function validateClient(
  input: unknown,
  index: number,
  subtreeNames: Set<string>,
): ClientRouteConfig {
  if (!isObject(input)) {
    throw new ConfigError(`routes.clients[${index}] must be an object`);
  }
  const subtree = input["subtree"];
  if (typeof subtree !== "string" || !subtreeNames.has(subtree)) {
    throw new ConfigError(
      `routes.clients[${index}].subtree must name a configured subtree`,
    );
  }
  const out: ClientRouteConfig = {
    subtree,
    filePattern: requireRegex(input["filePattern"], `routes.clients[${index}].filePattern`),
    callPattern: requireRegex(input["callPattern"], `routes.clients[${index}].callPattern`),
  };
  const scanPrefix = input["scanPrefix"];
  if (scanPrefix !== undefined) {
    if (typeof scanPrefix !== "string") {
      throw new ConfigError(`routes.clients[${index}].scanPrefix must be a string`);
    }
    out.scanPrefix = scanPrefix.replace(/\\/g, "/").replace(/\/+$/, "");
  }
  return out;
}

function requireRegex(v: unknown, label: string): string {
  if (typeof v !== "string" || v.length === 0) {
    throw new ConfigError(`\`${label}\` must be a non-empty regex string`);
  }
  try {
    new RegExp(v);
  } catch (err) {
    throw new ConfigError(`\`${label}\` is not a valid regex: ${(err as Error).message}`);
  }
  return v;
}

function asTestPaths(v: unknown, subtreeName: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.length > 0)) {
    throw new ConfigError(
      `subtree "${subtreeName}".testPaths must be an array of non-empty strings`,
    );
  }
  return (v as string[]).map((p) => p.replace(/\\/g, "/").replace(/\/+$/, ""));
}

function asStringArray(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) {
    throw new ConfigError("expected array of strings");
  }
  return v as string[];
}

function asAliasArray(
  v: unknown,
  subtreeName: string,
): SubtreeConfig["pathAliases"] {
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) {
    throw new ConfigError(`subtree "${subtreeName}".pathAliases must be an array`);
  }
  return v.map((entry, i) => {
    if (!isObject(entry))
      throw new ConfigError(
        `subtree "${subtreeName}".pathAliases[${i}] must be an object`,
      );
    if (typeof entry["prefix"] !== "string" || typeof entry["target"] !== "string") {
      throw new ConfigError(
        `subtree "${subtreeName}".pathAliases[${i}] must have string \`prefix\` and \`target\``,
      );
    }
    return { prefix: entry["prefix"], target: entry["target"] };
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
