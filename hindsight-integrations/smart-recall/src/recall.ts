/**
 * Resolve one host session to a Hindsight recall connection.
 *
 * This deliberately reuses the coding-agents config/bank/retain-stamp pipeline rather than
 * reimplementing it: disabled, optInOnly, requireGitRepo, paths/banks overrides, Cloud key
 * handling, session-root bank stability, tag resolution and auth headers all stay identical to
 * every other host. The only thing built here is the public memory view recall needs.
 */
import { applyBankConfig, loadConfig } from "../../coding-agents/src/core/config";
import type { Config } from "../../coding-agents/src/core/config";
import { BankResolutionError, deriveBankIdOrSkip } from "../../coding-agents/src/core/bank";
import { HindsightClient, localIsoTimestamp } from "../../coding-agents/src/core/hindsight";
import { commandHeaders } from "../../coding-agents/src/core/header-command";
import { resolveRecallTags } from "../../coding-agents/src/core/retain-stamp";
import { sessionRootDir } from "../../coding-agents/src/core/session-cache";
import type { Host } from "./settings";

/** The public memory shape approved context may carry. Server-private fields stay out. */
export interface Hit {
  id: string;
  text: string;
  type: string;
  tags: string[];
}

interface Workspace {
  cfg: Config;
  bankId: string;
}

/**
 * Resolve config for a workspace the same way the prompt hooks do, including the recorded session
 * root. Returns undefined whenever memory is off for this host/directory.
 */
function resolveWorkspace(
  host: Host,
  cwd: string,
  sessionRoot: string
): Workspace | undefined {
  const base = loadConfig({ harness: host });
  if (base.disabled) return undefined;
  const derived = deriveBankIdOrSkip(base, cwd, host, sessionRoot);
  if (derived === null) return undefined;
  const { cfg, bankId } = applyBankConfig(base, derived, cwd);
  if (cfg.disabled) return undefined;
  return { cfg, bankId };
}

/** An endpoint identity without credentials, query or fragment, so a scope key carries no secrets. */
function endpointKey(apiUrl: string): string {
  try {
    const url = new URL(apiUrl);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return apiUrl
      .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1")
      .replace(/[?#].*$/, "")
      .replace(/\/+$/, "");
  }
}

/** Deterministic identity for the effective read scope: endpoint + bank + resolved tag filter. */
function buildScopeKey(
  apiUrl: string,
  bankId: string,
  tags: string[],
  tagsMatch: string
): string {
  const filter = [...new Set(tags)].sort();
  return JSON.stringify({
    endpoint: endpointKey(apiUrl),
    bank: bankId,
    tags: filter,
    tagsMatch: filter.length ? tagsMatch : "any",
  });
}

/** Keep only valid public hits; unknown/private server fields are dropped, never passed through. */
function toHit(raw: unknown): Hit | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id.trim()) return undefined;
  if (typeof r.text !== "string" || !r.text.trim()) return undefined;
  if (typeof r.type !== "string" || !r.type.trim()) return undefined;
  let tags: string[];
  if (r.tags === undefined || r.tags === null) tags = [];
  else if (Array.isArray(r.tags)) {
    const strings: string[] = [];
    for (const tag of r.tags) {
      if (typeof tag !== "string") return undefined;
      strings.push(tag);
    }
    tags = strings;
  } else return undefined;
  return { id: r.id, text: r.text.trim(), type: r.type, tags };
}

/**
 * Connect one host session to the bank it resolved. Returns undefined when memory is disabled,
 * outside opt-in/git requirements, unresolvable, or when a configured recall filter cannot be
 * resolved safely (e.g. its project value is missing).
 */
export function connect(
  host: Host,
  sessionId: string,
  cwd: string
): {
  bankId: string;
  scopeKey: string;
  writeTools: boolean;
  injectQueryStrip: string[];
  displayInjection?: "off" | "summary" | "full";
  recall: (query: string) => Promise<Hit[]>;
} | undefined {
  const sessionRoot = sessionRootDir(host, sessionId, cwd);
  const workspace = resolveWorkspace(host, cwd, sessionRoot);
  if (!workspace) return undefined;
  const { cfg, bankId } = workspace;

  let tags: string[];
  try {
    tags = resolveRecallTags(
      cfg.recallTags,
      { directory: cwd, sessionRoot, harness: host, bankId, sessionId },
      cfg.recallTagGroups,
      cfg.recallTagsMatch
    );
  } catch (error) {
    // A failed project/git probe must not silently widen a filtered read to the whole bank.
    if (error instanceof BankResolutionError) return undefined;
    throw error;
  }
  if (
    cfg.recallTags.length > 0 &&
    (!tags.length ||
      tags.some((tag) => tag === "unknown" || tag.endsWith(":") || tag.endsWith(":unknown")))
  )
    return undefined;

  const client = new HindsightClient({
    apiUrl: cfg.apiUrl,
    apiToken: cfg.apiToken,
    headers: cfg.apiHeaders,
    headersProvider: commandHeaders(cfg.apiHeadersCommand),
    bank: bankId,
    recallOptions: cfg.recallOptions,
    recallTags: tags,
    recallTagsMatch: cfg.recallTagsMatch,
    tokenProvider: () => {
      const live = resolveWorkspace(host, cwd, sessionRoot);
      return live && live.cfg.apiUrl === cfg.apiUrl ? live.cfg.apiToken : cfg.apiToken;
    },
  });

  const scopeKey = buildScopeKey(client.apiUrl, bankId, tags, cfg.recallTagsMatch);

  const recall = async (query: string): Promise<Hit[]> => {
    // Same field precedence as HindsightClient.recallObservations: a pinned query_timestamp or
    // any other recallOptions key survives; resolved recallTags override recallOptions.tags; the
    // caller's query is always last.
    const body = {
      query_timestamp: localIsoTimestamp(),
      ...client.recallOptions,
      ...(tags.length ? { tags, tags_match: cfg.recallTagsMatch } : {}),
      query,
    };
    // Timeouts, auth failures and malformed JSON propagate: the engine owns the user-facing notice.
    const response = await client.req(
      "POST",
      client.bankUrl("/memories/recall"),
      body,
      [],
      cfg.injectTimeoutMs
    );
    if (response.status === 404) return [];

    const payload: unknown = await response.json();
    if (!payload || typeof payload !== "object" || !("results" in payload)) return [];
    const results = payload.results;
    if (!Array.isArray(results)) return [];
    const hits: Hit[] = [];
    for (const item of results) {
      const hit = toHit(item);
      if (hit) hits.push(hit);
    }
    return hits;
  };

  return {
    bankId,
    scopeKey,
    writeTools: cfg.writeTools,
    injectQueryStrip: cfg.injectQueryStrip,
    displayInjection: cfg.displayInjection,
    recall,
  };
}
