/**
 * Config-driven route extractor.
 *
 * Two halves: validateConfig() acceptance/rejection of the `routes` block,
 * and extractRouteEdges() against a real `mkdtemp` git repo that reproduces
 * the conventions the extractor previously hardcoded (Go/Fiber server,
 * TypeScript + Dart Dio clients) — proving the old behaviour is recoverable
 * purely from config, and that no-config yields no edges.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateConfig } from "../src/config.js";
import { extractRouteEdges } from "../src/routes.js";
import { buildBundle } from "../src/build.js";
import type { RoutesConfig, SubtreeConfig } from "../src/types.js";

function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn("git", args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    proc.stdout.on("data", (b) => (stdout += b.toString("utf8")));
    proc.on("error", reject);
    proc.on("close", (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(`git ${args.join(" ")} exited ${code}`)),
    );
  });
}

const SUBTREES: SubtreeConfig[] = [
  { name: "server", language: "go", subpath: "server" },
  { name: "website", language: "typescript", subpath: "website" },
  { name: "mobile", language: "dart", subpath: "mobile/lib" },
];

// A config that reproduces a typical server/clients route convention.
const EXAMPLE_ROUTES: RoutesConfig = {
  server: {
    subtree: "server",
    scanPrefix: "api",
    routeFilePattern: "/api/routes/[^/]+_routes\\.go$",
    routePattern:
      "\\w+\\.(?<method>Get|Post|Put|Patch|Delete)\\s*\\(\\s*\"(?<path>[^\"]+)\"",
    mounts: {
      mountFilePattern: "/api/setup\\.go$",
      mountPattern:
        "app\\.Mount\\s*\\(\\s*\"(?<prefix>[^\"]+)\"\\s*,\\s*route_setup\\.(?<ref>\\w+)\\s*\\(",
      dispatch: {
        filePattern: "/api/setup/route_setup/[^/]+\\.go$",
        pattern: "func\\s+(?<ref>\\w+)\\s*\\([\\s\\S]*?routes\\.(?<key>\\w+)\\s*\\{",
      },
      routeKeyPattern: "func\\s+\\(\\s*\\w+\\s+\\*(?<key>\\w+)\\s*\\)\\s+\\w+\\s*\\(",
    },
  },
  clients: [
    {
      subtree: "website",
      filePattern: "\\.api(?:-service)?\\.ts$",
      callPattern:
        "httpClient\\.(?<method>get|post|put|patch|delete)\\s*(?:<[^>]+>)?\\s*\\(\\s*[`'\"](?<path>[^`'\"]+)",
    },
    {
      subtree: "mobile",
      filePattern: "api[^/]*\\.service\\.dart$",
      callPattern:
        "\\b_?dio\\.(?<method>get|post|put|patch|delete)\\s*(?:<[^>]+>)?\\s*\\(\\s*['\"](?<path>[^'\"]+)",
    },
  ],
};

describe("validateConfig routes", () => {
  const base = { version: 1, subtrees: SUBTREES };

  it("accepts a full routes block", () => {
    const cfg = validateConfig({ ...base, routes: EXAMPLE_ROUTES });
    expect(cfg.routes?.server.subtree).toBe("server");
    expect(cfg.routes?.clients).toHaveLength(2);
    expect(cfg.routes?.server.mounts?.dispatch?.filePattern).toBeDefined();
  });

  it("accepts a minimal server (no mounts) + one client", () => {
    const cfg = validateConfig({
      ...base,
      routes: {
        server: {
          subtree: "server",
          routeFilePattern: "_routes\\.go$",
          routePattern: "\\.(?<method>Get)\\(\"(?<path>[^\"]+)\"",
        },
        clients: [{ subtree: "website", filePattern: "\\.ts$", callPattern: "x" }],
      },
    });
    expect(cfg.routes?.server.mounts).toBeUndefined();
  });

  it("rejects a server subtree that isn't configured", () => {
    expect(() =>
      validateConfig({
        ...base,
        routes: { ...EXAMPLE_ROUTES, server: { ...EXAMPLE_ROUTES.server, subtree: "nope" } },
      }),
    ).toThrow(/server\.subtree/);
  });

  it("rejects an empty clients array", () => {
    expect(() =>
      validateConfig({ ...base, routes: { server: EXAMPLE_ROUTES.server, clients: [] } }),
    ).toThrow(/clients.*non-empty/);
  });

  it("rejects an invalid regex", () => {
    expect(() =>
      validateConfig({
        ...base,
        routes: {
          server: { ...EXAMPLE_ROUTES.server, routePattern: "(" },
          clients: EXAMPLE_ROUTES.clients,
        },
      }),
    ).toThrow(/not a valid regex/);
  });

  it("leaves routes undefined when absent", () => {
    const cfg = validateConfig(base);
    expect(cfg.routes).toBeUndefined();
  });
});

// Git subprocesses (init/commit/cat-file) are slow under sandboxed CI.
describe("extractRouteEdges", { timeout: 60_000 }, () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "orca-routes-"));
    await runGit(dir, ["init", "-q"]);
    await runGit(dir, ["config", "user.email", "t@t.t"]);
    await runGit(dir, ["config", "user.name", "t"]);
    await runGit(dir, ["config", "commit.gpgsign", "false"]);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function write(relPath: string, content: string): Promise<void> {
    const abs = join(dir, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }

  async function commit(msg: string): Promise<string> {
    await runGit(dir, ["add", "-A"]);
    await runGit(dir, ["commit", "-qm", msg]);
    return (await runGit(dir, ["rev-parse", "HEAD"])).trim();
  }

  async function seedExample(): Promise<void> {
    await write(
      "server/api/setup.go",
      `package api
func Register(app *fiber.App) {
  app.Mount("/widget", route_setup.WidgetRoutesSetup(deps))
}
`,
    );
    await write(
      "server/api/setup/route_setup/widget.go",
      `package route_setup
func WidgetRoutesSetup(d *Deps) *fiber.App {
  return routes.WidgetRoutes{}.GetRoutes()
}
`,
    );
    await write(
      "server/api/routes/widget_routes.go",
      `package routes
func (r *WidgetRoutes) GetRoutes() *fiber.App {
  router := fiber.New()
  router.Get("/:id/user", handler)
  router.Post("/:id/member", handler)
  return router
}
`,
    );
    await write(
      "website/widget.api.ts",
      `export class WidgetApi {
  getUser(id: string) { return httpClient.get<User>(\`/widget/\${id}/user\`); }
}
`,
    );
    await write(
      "mobile/lib/widget.api.service.dart",
      `class WidgetApiService {
  Future getUser(String id) => _dio.get('/widget/\$id/user');
}
`,
    );
  }

  it("reproduces the example route graph from config", async () => {
    await seedExample();
    const sha = await commit("init");

    const edges = await extractRouteEdges({
      cwd: dir,
      baseRef: sha,
      headRef: sha,
      routes: EXAMPLE_ROUTES,
      subtrees: SUBTREES,
    });

    const getUser = edges.find((e) => e.path_display === "/widget/:id/user");
    expect(getUser).toBeDefined();
    expect(getUser?.method).toBe("GET");
    expect(getUser?.server_file).toBe("server/api/routes/widget_routes.go");

    // The TS client wins the match (first client subtree in config order).
    expect(getUser?.client_file).toBe("website/widget.api.ts");
    expect(getUser?.client_subtree).toBe("website");

    // The POST route has no client caller -> orphan edge.
    const postMember = edges.find((e) => e.path_display === "/widget/:id/member");
    expect(postMember?.method).toBe("POST");
    expect(postMember?.client_file).toBeNull();
    expect(postMember?.client_subtree).toBeNull();
  });

  it("marks added/removed across refs", async () => {
    await seedExample();
    const baseSha = await commit("init");

    await write(
      "server/api/routes/widget_routes.go",
      `package routes
func (r *WidgetRoutes) GetRoutes() *fiber.App {
  router := fiber.New()
  router.Get("/:id/user", handler)
  return router
}
`,
    );
    const headSha = await commit("drop member route");

    const edges = await extractRouteEdges({
      cwd: dir,
      baseRef: baseSha,
      headRef: headSha,
      routes: EXAMPLE_ROUTES,
      subtrees: SUBTREES,
    });

    expect(edges.find((e) => e.path_display === "/widget/:id/user")?.status).toBe("unchanged");
    expect(edges.find((e) => e.path_display === "/widget/:id/member")?.status).toBe("removed");
  });

  it("returns [] when no routes config shapes are present", async () => {
    await write("server/api/routes/empty_routes.go", "package routes\n");
    const sha = await commit("empty");
    const edges = await extractRouteEdges({
      cwd: dir,
      baseRef: sha,
      headRef: sha,
      routes: EXAMPLE_ROUTES,
      subtrees: SUBTREES,
    });
    expect(edges).toEqual([]);
  });

  it("build() omits route_edges when config has no routes block", async () => {
    await write(
      "website/widget.api.ts",
      "export const get = (id: string) => httpClient.get(`/widget/${id}/user`);\n",
    );
    const sha = await commit("init");
    const bundle = await buildBundle({
      config: { version: 1, subtrees: [{ name: "website", language: "typescript", subpath: "website" }] },
      cwd: dir,
      base: sha,
      head: sha,
    });
    expect(bundle.route_edges).toBeUndefined();
    expect(bundle.flow).toBeUndefined();
    expect(bundle.subtrees["website"]).toBeDefined();
  });
});
