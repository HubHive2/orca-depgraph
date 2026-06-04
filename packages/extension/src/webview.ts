/**
 * Webview panel singleton, HTML loading and message routing.
 *
 * The viewer is a self-contained HTML document shipped by the core package
 * (copied to `dist/media/viewer.html` by our esbuild post-build step). It
 * carries two template placeholders we replace at panel-open / update time:
 *
 *   - `__ORCA_DATA__`   — the JSON-serialised bundle, sanitised so embedded
 *     `</script>` sequences cannot escape the inline script tag.
 *   - `__BUILD_STAMP__` — an ISO timestamp shown in the viewer chrome.
 *
 * The panel posts messages back to the extension; the only one we handle today
 * is `{ type: "openFile", path, line? }` which opens the file in an editor.
 */

import * as vscode from "vscode";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { OrcaAnchor, OrcaBundle } from "orca-core";
import { getPanel, setPanel } from "./state";
import { getReviewController, reviewController } from "./review";

interface OpenFileMessage {
  type: "openFile";
  path: string;
  line?: number;
}

interface LoadFileMessage {
  type: "loadFile";
  requestId: number;
  path: string;
}

interface ReviewMessage {
  type:
    | "review.refresh"
    | "review.postComment"
    | "review.postReply"
    | "review.editComment"
    | "review.deleteComment"
    | "review.setResolved"
    | "review.askClaude";
  requestId?: number;
  anchor?: OrcaAnchor;
  body?: string;
  commentId?: number;
  inReplyToId?: number;
  rootCommentId?: number;
  resolved?: boolean;
  commentIds?: number[];
  instructions?: string;
}

function isReviewMessage(msg: unknown): msg is ReviewMessage {
  if (typeof msg !== "object" || msg === null) return false;
  const t = (msg as { type?: unknown }).type;
  return (
    typeof t === "string" &&
    (t === "review.refresh" ||
      t === "review.postComment" ||
      t === "review.postReply" ||
      t === "review.editComment" ||
      t === "review.deleteComment" ||
      t === "review.setResolved" ||
      t === "review.askClaude")
  );
}

/**
 * Webview-originated messages arrive untyped from the host. We accept
 * `unknown` and validate at the boundary.
 */
function isOpenFileMessage(msg: unknown): msg is OpenFileMessage {
  if (typeof msg !== "object" || msg === null) return false;
  const m = msg as Record<string, unknown>;
  if (m["type"] !== "openFile") return false;
  if (typeof m["path"] !== "string" || !m["path"]) return false;
  if (m["line"] !== undefined && typeof m["line"] !== "number") return false;
  return true;
}

function isLoadFileMessage(msg: unknown): msg is LoadFileMessage {
  if (typeof msg !== "object" || msg === null) return false;
  const m = msg as Record<string, unknown>;
  if (m["type"] !== "loadFile") return false;
  if (typeof m["requestId"] !== "number") return false;
  if (typeof m["path"] !== "string" || !m["path"]) return false;
  return true;
}

/**
 * Open the viewer panel with the given bundle, or reveal+update the existing
 * panel if one is already open.
 */
export async function openOrRevealPanel(
  context: vscode.ExtensionContext,
  bundle: OrcaBundle,
): Promise<vscode.WebviewPanel> {
  const existing = getPanel();
  if (existing) {
    existing.reveal(undefined, true);
    await updatePanelHtml(context, existing, bundle);
    return existing;
  }

  const panel = vscode.window.createWebviewPanel(
    "orca",
    "Orca",
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, "dist", "media"),
      ],
    },
  );

  panel.onDidDispose(
    () => {
      setPanel(null);
    },
    undefined,
    context.subscriptions,
  );

  panel.webview.onDidReceiveMessage(
    (msg: unknown) => {
      handleMessage(msg, panel).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        vscode.window.showErrorMessage(`Orca: ${message}`);
      });
    },
    undefined,
    context.subscriptions,
  );

  // The review controller's poll loop respects `panel.active`; refresh
  // eagerly on focus changes so users see comments without waiting up to
  // 60s for the next tick.
  panel.onDidChangeViewState(
    () => {
      if (panel.active) {
        const rc = reviewController();
        if (rc && rc.isActive()) {
          void rc.refresh().catch(() => undefined);
        }
      }
    },
    undefined,
    context.subscriptions,
  );

  setPanel(panel);
  await updatePanelHtml(context, panel, bundle);
  return panel;
}

/**
 * Push a freshly-built bundle to the open panel via postMessage so the viewer
 * can re-render without a full HTML reload. Used by live-mode rebuilds.
 *
 * Returns true if a panel was open to receive the message.
 */
export function postBundleUpdate(bundle: OrcaBundle): boolean {
  const panel = getPanel();
  if (!panel) return false;
  void panel.webview.postMessage({ type: "graph", data: bundle });
  return true;
}

/**
 * Read the viewer template from disk, substitute placeholders, and assign it
 * to the panel's webview.
 */
async function updatePanelHtml(
  context: vscode.ExtensionContext,
  panel: vscode.WebviewPanel,
  bundle: OrcaBundle,
): Promise<void> {
  const viewerHtml = await loadViewerHtml(context);
  const visNetworkUri = panel.webview
    .asWebviewUri(
      vscode.Uri.joinPath(
        context.extensionUri,
        "dist",
        "media",
        "vis-network.min.js",
      ),
    )
    .toString();
  panel.webview.html = renderHtmlWithBundle(viewerHtml, bundle, {
    cspSource: panel.webview.cspSource,
    visNetworkUri,
  });
}

/**
 * Locate the viewer template file relative to the extension's install
 * directory. Esbuild copies it to `dist/media/viewer.html` post-build.
 */
async function loadViewerHtml(
  context: vscode.ExtensionContext,
): Promise<string> {
  const viewerPath = join(
    context.extensionUri.fsPath,
    "dist",
    "media",
    "viewer.html",
  );
  try {
    return await readFile(viewerPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `unable to load viewer template at ${viewerPath}: ${message}`,
    );
  }
}

/**
 * Substitute the bundle data and a build stamp into the viewer template.
 *
 * Exposed for testing and so the core's `renderHtml` is not strictly required
 * — we do the same substitution it does, just on a template we loaded
 * ourselves. (We keep this as a separate path from `renderHtml` to avoid an
 * extra file read of `viewerPath` inside the core.)
 */
interface WebviewRenderOptions {
  /** `webview.cspSource` — the origin the webview serves vscode-resource URIs from. */
  cspSource: string;
  /** webview-asWebviewUri of the bundled vis-network.min.js. */
  visNetworkUri: string;
}

/**
 * The viewer is shipped both as a standalone HTML file (CLI emit, opened in
 * a browser) and inside a VS Code webview. Webviews enforce a stricter
 * security model that the static file form doesn't have to satisfy:
 *
 *   1. Inline scripts require an explicit CSP — without one, the bootstrap
 *      `<script>` blocks won't run and the UI hangs on "Loading dependency
 *      graph…".
 *   2. Cross-origin script sources are blocked even with a meta CSP, so the
 *      `<script src="https://unpkg.com/vis-network…">` in the viewer can't
 *      load. We vendor `vis-network.min.js` and rewrite the src to a
 *      webview-resource URI.
 *
 * Both are handled here at render time so the viewer template stays
 * web-deployable as-is.
 */
function buildWebviewCsp(cspSource: string, nonce: string): string {
  // `'unsafe-eval'` is needed because vis-network constructs functions via
  // `Function(...)` internally. Inline `<script>` blocks run via a per-render
  // nonce instead of `'unsafe-inline'`, so a crafted node/string can't inject
  // an executable inline script of its own.
  return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${cspSource} 'nonce-${nonce}' 'unsafe-eval'; style-src ${cspSource} 'unsafe-inline'; img-src ${cspSource} data: https:; font-src ${cspSource} data:; connect-src ${cspSource};">`;
}

/** A 128-bit base64 nonce for the per-render CSP and the viewer's inline scripts. */
function generateNonce(): string {
  return randomBytes(16).toString("base64");
}

export function renderHtmlWithBundle(
  viewerHtml: string,
  bundle: OrcaBundle,
  webview: WebviewRenderOptions,
): string {
  // Embedding raw JSON inside an inline `<script>` is a minefield of escaping
  // rules \u2014 `</script>` ending, U+2028/U+2029 as JS line terminators inside
  // string literals, JSON.stringify outputting raw surrogates, etc. We
  // sidestep the whole class by base64-encoding the bundle and decoding +
  // parsing it at runtime in the viewer. Base64 is pure ASCII (A-Z, a-z,
  // 0-9, +/=) and safe in every context.
  const dataB64 = Buffer.from(JSON.stringify(bundle), "utf8").toString(
    "base64",
  );
  const dataExpr = `JSON.parse(new TextDecoder().decode(Uint8Array.from(atob("${dataB64}"), c => c.charCodeAt(0))))`;
  const stamp = new Date().toISOString();
  const nonce = generateNonce();
  const csp = buildWebviewCsp(webview.cspSource, nonce);
  return viewerHtml
    .replace(/<head>/i, `<head>\n${csp}`)
    .replace(
      /https:\/\/unpkg\.com\/vis-network@[^"]+\/vis-network\.min\.js/g,
      webview.visNetworkUri,
    )
    // Tag every inline `<script>` (those with no `src=`) with the per-render
    // nonce so they run under the nonce'd CSP. The vis-network `<script src=…>`
    // is left untouched — it loads as a webview-resource via `script-src`.
    .replace(/<script(?![^>]*\bsrc=)([^>]*)>/gi, `<script nonce="${nonce}"$1>`)
    .replace(/__ORCA_DATA__/g, dataExpr)
    .replace(/__BUILD_STAMP__/g, stamp);
}

async function handleMessage(
  msg: unknown,
  panel: vscode.WebviewPanel,
): Promise<void> {
  if (isLoadFileMessage(msg)) {
    await handleLoadFile(msg, panel);
    return;
  }
  if (isReviewMessage(msg)) {
    await handleReviewMessage(msg, panel);
    return;
  }
  if (!isOpenFileMessage(msg)) return;

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) {
    throw new Error("no workspace folder open");
  }

  // Same guard as handleLoadFile: a compromised webview must not be able to
  // open files outside the workspace via `..`, an absolute path, or a Windows
  // drive prefix.
  if (
    msg.path.includes("..") ||
    msg.path.startsWith("/") ||
    /^[a-zA-Z]:/.test(msg.path)
  ) {
    throw new Error("invalid path");
  }

  const fileUri = vscode.Uri.joinPath(workspaceFolder.uri, msg.path);
  const doc = await vscode.workspace.openTextDocument(fileUri);
  const editor = await vscode.window.showTextDocument(doc, {
    preview: false,
    viewColumn: vscode.ViewColumn.One,
  });
  if (typeof msg.line === "number" && msg.line > 0) {
    const lineIndex = Math.max(0, msg.line - 1);
    const position = new vscode.Position(lineIndex, 0);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(
      new vscode.Range(position, position),
      vscode.TextEditorRevealType.InCenter,
    );
  }
}

/**
 * Reply to a viewer `loadFile` request with the file's contents (or an error
 * string). Reads via vscode.workspace.fs so it works against any workspace
 * URI scheme — local FS today, but also virtual filesystems if a future user
 * opens Orca against one.
 *
 * Validates that the resolved path stays inside the workspace folder to keep
 * the request from being abused to exfiltrate arbitrary files on disk.
 */
async function handleLoadFile(
  msg: LoadFileMessage,
  panel: vscode.WebviewPanel,
): Promise<void> {
  const reply = (payload: { contents?: string; error?: string }): void => {
    void panel.webview.postMessage({
      type: "loadFileResult",
      requestId: msg.requestId,
      ...payload,
    });
  };

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) {
    reply({ error: "no workspace folder open" });
    return;
  }

  if (msg.path.includes("..") || msg.path.startsWith("/") || /^[a-zA-Z]:/.test(msg.path)) {
    reply({ error: "invalid path" });
    return;
  }

  const fileUri = vscode.Uri.joinPath(workspaceFolder.uri, msg.path);
  try {
    const bytes = await vscode.workspace.fs.readFile(fileUri);
    reply({ contents: new TextDecoder("utf-8").decode(bytes) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    reply({ error: message });
  }
}

/**
 * Route a review-related message from the webview to the controller.
 * On success the controller broadcasts a fresh bundle via postBundleUpdate;
 * on failure we surface the error to the user.
 */
async function handleReviewMessage(
  msg: ReviewMessage,
  panel: vscode.WebviewPanel,
): Promise<void> {
  const rc = getReviewController();
  const reply = (payload: { ok: boolean; error?: string }): void => {
    if (typeof msg.requestId !== "number") return;
    void panel.webview.postMessage({
      type: "review.result",
      requestId: msg.requestId,
      ...payload,
    });
  };
  try {
    switch (msg.type) {
      case "review.refresh":
        await rc.refresh();
        break;
      case "review.postComment":
        if (!msg.anchor || typeof msg.body !== "string") {
          throw new Error("postComment requires anchor + body");
        }
        await rc.postComment({ anchor: msg.anchor, body: msg.body });
        break;
      case "review.postReply":
        if (typeof msg.inReplyToId !== "number" || typeof msg.body !== "string") {
          throw new Error("postReply requires inReplyToId + body");
        }
        await rc.postReply({ inReplyToId: msg.inReplyToId, body: msg.body });
        break;
      case "review.editComment":
        if (typeof msg.commentId !== "number" || typeof msg.body !== "string") {
          throw new Error("editComment requires commentId + body");
        }
        await rc.editComment({ commentId: msg.commentId, body: msg.body });
        break;
      case "review.deleteComment":
        if (typeof msg.commentId !== "number") {
          throw new Error("deleteComment requires commentId");
        }
        await rc.deleteComment(msg.commentId);
        break;
      case "review.setResolved":
        if (
          typeof msg.rootCommentId !== "number" ||
          typeof msg.resolved !== "boolean"
        ) {
          throw new Error("setResolved requires rootCommentId + resolved");
        }
        await rc.setResolved({
          rootCommentId: msg.rootCommentId,
          resolved: msg.resolved,
        });
        break;
      case "review.askClaude": {
        if (!Array.isArray(msg.commentIds)) {
          throw new Error("askClaude requires commentIds");
        }
        const ids = msg.commentIds.filter(
          (n): n is number => typeof n === "number",
        );
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
          throw new Error("no open workspace folder");
        }
        // Driving an agent run is high-impact (it can edit files / run tools),
        // so gate it behind an explicit confirmation rather than trusting a
        // bare webview message — limits the blast radius of any viewer XSS.
        const proceed = await vscode.window.showWarningMessage(
          ids.length === 1
            ? "Ask Claude to address this review comment? This starts an agent run that can modify files."
            : `Ask Claude to address ${ids.length} review comments? This starts an agent run that can modify files.`,
          { modal: true },
          "Ask Claude",
        );
        if (proceed !== "Ask Claude") {
          break;
        }
        await rc.askClaude({
          workspaceRoot: workspaceFolder.uri.fsPath,
          commentIds: ids,
          instructions:
            typeof msg.instructions === "string" ? msg.instructions : "",
        });
        break;
      }
    }
    reply({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`Orca: ${message}`);
    reply({ ok: false, error: message });
  }
}
