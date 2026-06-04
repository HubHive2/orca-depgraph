/**
 * orca-core — public API.
 */

export * from "./types.js";
export { BaseAdapter } from "./adapter.js";
export { loadConfig, validateConfig } from "./config.js";
export { buildBundle } from "./build.js";
export { writeBundle, renderHtml } from "./emit.js";
export { getAdapter, registerAdapter, builtinAdapters } from "./adapters/index.js";
export { orcaInit } from "./init.js";
export type { InitOptions, InitResult } from "./init.js";

export {
  getGitConfigEmail,
  getGitConfigEmailWithRunner,
} from "./git.js";
export type { GitConfigRunner } from "./git.js";

export {
  GitHubBridge,
  GitHubBridgeError,
  GitHubCliMissingError,
  GitHubAuthError,
  GitHubRepoNotFoundError,
  GitHubNetworkError,
  classifyGhError,
  extractPrUrl,
  extractPrNumberFromUrl,
  parseReviewComments,
  filterNewSince,
} from "./github/index.js";
export type {
  GhInvocation,
  GhResult,
  ProcessRunner,
  OpenDraftPrArgs,
  OpenDraftPrResult,
  UpdatePrArgs,
  UpdatePrResult,
  GitHubBridgeOptions,
  ReviewComment,
  ReadReviewCommentsArgs,
  PushReplyArgs,
  AddLabelArgs,
} from "./github/index.js";
