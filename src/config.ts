import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * Environment configuration. Parsed once at startup.
 *
 * CIVITAI_API_URL is the base for BOTH the REST (/api/v1) and tRPC (/api/trpc)
 * clients. In-cluster this is overridden to e.g. http://civitai-app:3000 so the
 * server talks to the internal service instead of the public site.
 *
 * CIVITAI_WEB_URL is the SEPARATE public website base used to build user-facing
 * links in tool output (post/model/image/article URLs). It must stay public even
 * when apiUrl points at an internal cluster service — otherwise tools would hand
 * users un-clickable in-cluster URLs. apiUrl defaults to https://civitai.red;
 * webUrl defaults to apiUrl when that is a public civitai site, else civitai.com.
 */
const TransportEnum = z.enum(['http', 'stdio']);

/** Parse a comma-separated env list into a trimmed, lowercased, deduped array. */
function csvList(raw: string | undefined): string[] | undefined {
  if (raw == null) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  return items.length > 0 ? Array.from(new Set(items)) : undefined;
}

const DEFAULT_UPLOAD_MAX_BYTES = 10 * 1024 * 1024; // 10 MB

const ConfigSchema = z.object({
  apiUrl: z
    .string()
    .url()
    .default('https://civitai.red')
    .transform((u) => u.replace(/\/+$/, '')),
  /**
   * Public website base for user-facing links in tool output (post/model/image/
   * profile URLs). Distinct from apiUrl: apiUrl may be an internal cluster service,
   * but links handed to users must point at the public site. Unset: see withWebUrl.
   */
  webUrl: z
    .string()
    .url()
    .optional()
    .transform((u) => (u ? u.replace(/\/+$/, '') : u)),
  apiKey: z.string().min(1).optional(),
  /**
   * A file that holds the key, read again on every request, for a server on the
   * user's own machine (stdio). Used when CIVITAI_API_KEY is unset, so a key the
   * user saves later takes effect without restarting the server. Ignored over HTTP.
   */
  apiKeyFile: z.string().min(1).optional(),
  transport: TransportEnum.default('http'),
  port: z.coerce.number().int().positive().default(3100),
  userId: z.coerce.number().int().positive().optional(),
  /** Max bytes for any server-side user-URL fetch / base64 decode (image upload). */
  uploadMaxBytes: z.coerce.number().int().positive().default(DEFAULT_UPLOAD_MAX_BYTES),
  /** Optional allowlist of hostnames the server may fetch user URLs from. */
  uploadAllowedHosts: z.array(z.string()).optional(),
  /** Optional allowlist of Host headers for MCP DNS-rebinding protection. */
  mcpAllowedHosts: z.array(z.string()).optional(),
  /**
   * Optional canonical public base URL (e.g. https://mcp.civitai.com). When set,
   * the advertised MCP endpoint / llms.txt / landing-page URLs use this instead
   * of deriving the origin from the request Host header. Useful when the server
   * sits behind a proxy that does not forward Host/X-Forwarded-* reliably, so the
   * hosted deployment always advertises its canonical address. Default: unset
   * (keep the Host-derivation behavior).
   */
  publicBaseUrl: z
    .string()
    .url()
    .optional()
    .transform((u) => (u ? u.replace(/\/+$/, '') : u)),
  /**
   * Gate for the one-click OAuth surface (RFC 9728 protected-resource metadata +
   * the 401 WWW-Authenticate challenge). Default OFF: until Civitai's OAuth
   * Dynamic Client Registration ships, an unauthenticated call to an auth-required
   * tool returns the normal "set CIVITAI_API_KEY" tool error instead of a 401 that
   * would bounce the client into an OAuth flow that dead-ends at the missing
   * register endpoint. Flip to true once DCR is live.
   */
  oauthEnabled: z
    .union([z.boolean(), z.string()])
    .default(false)
    .transform((v) => v === true || v === 'true' || v === '1'),
  /**
   * Send the caller's own browsing level on searches. Default OFF: no level is
   * sent for anyone. Requires a Cloudflare-fronted deployment; see deploy notes.
   */
  forwardUserBrowsingLevel: z
    .union([z.boolean(), z.string()])
    .default(false)
    .transform((v) => v === true || v === 'true' || v === '1'),
  /**
   * The server runs on its user's own machine: spawned over stdio, or over HTTP
   * reached only from that machine. Default OFF. When on, searches use the
   * browsing level of the account whose key makes the call, with no region
   * headers needed: the site sees that machine's own address. The key must still
   * be the caller's (see AuthContext.keyIsCaller). Not for a shared deployment.
   */
  localUserBrowsingLevel: z
    .union([z.boolean(), z.string()])
    .default(false)
    .transform((v) => v === true || v === 'true' || v === '1'),
  /**
   * Register the Browse tools only (search and read, no account action). Default
   * OFF. For an agent that should search with a key but never post, comment,
   * react or send a message.
   */
  browseOnly: z
    .union([z.boolean(), z.string()])
    .default(false)
    .transform((v) => v === true || v === 'true' || v === '1'),
});

const PUBLIC_SITES = new Set(['civitai.com', 'civitai.red']);
const FALLBACK_WEB_URL = 'https://civitai.com';

/** An unset webUrl follows apiUrl when that is a public civitai site, else civitai.com. */
function withWebUrl(c: z.infer<typeof ConfigSchema>): Config {
  if (c.webUrl) return { ...c, webUrl: c.webUrl };
  const api = new URL(c.apiUrl);
  const isPublicSite = api.protocol === 'https:' && PUBLIC_SITES.has(api.hostname);
  return { ...c, webUrl: isPublicSite ? api.origin : FALLBACK_WEB_URL };
}

/**
 * The key a launcher passed, or undefined when it passed none. A client config
 * that fills the key from a variable (`"CIVITAI_API_KEY": "${CIVITAI_TOKEN}"`)
 * hands over an empty string, or the placeholder itself, when that variable is
 * not set: both mean "no key", not a bad one.
 */
function keyFromEnv(value: string | undefined): string | undefined {
  const key = value?.trim();
  return !key || /^\$\{[^}]*\}$/.test(key) ? undefined : key;
}

/**
 * The key a stdio server finds when it has none from the environment: the
 * trimmed first line of CIVITAI_API_KEY_FILE, or undefined when that file is
 * unset, missing, unreadable or empty. Never throws, never logs the value.
 */
export function keyFromFile(config: Pick<Config, 'transport' | 'apiKeyFile'>): string | undefined {
  if (config.transport !== 'stdio' || !config.apiKeyFile) return undefined;
  try {
    const first = readFileSync(config.apiKeyFile, 'utf8').split(/\r?\n/, 1)[0];
    return keyFromEnv(first);
  } catch {
    return undefined;
  }
}

export type Config = z.infer<typeof ConfigSchema> & { webUrl: string };

/**
 * Build a Config from a raw env-like record. Exported (rather than reading
 * process.env directly) so tests can exercise parsing without mutating globals.
 */
export function parseConfig(env: Record<string, string | undefined>): Config {
  return withWebUrl(ConfigSchema.parse({
    apiUrl: env.CIVITAI_API_URL,
    webUrl: env.CIVITAI_WEB_URL,
    apiKey: keyFromEnv(env.CIVITAI_API_KEY),
    apiKeyFile: keyFromEnv(env.CIVITAI_API_KEY_FILE),
    transport: env.MCP_TRANSPORT,
    port: env.PORT,
    userId: env.CIVITAI_USER_ID,
    uploadMaxBytes: env.CIVITAI_UPLOAD_MAX_BYTES,
    uploadAllowedHosts: csvList(env.CIVITAI_UPLOAD_ALLOWED_HOSTS),
    mcpAllowedHosts: csvList(env.MCP_ALLOWED_HOSTS),
    publicBaseUrl: env.PUBLIC_BASE_URL,
    oauthEnabled: env.OAUTH_ENABLED,
    forwardUserBrowsingLevel: env.FORWARD_USER_BROWSING_LEVEL,
    localUserBrowsingLevel: env.LOCAL_USER_BROWSING_LEVEL,
    browseOnly: env.CIVITAI_BROWSE_ONLY,
  }));
}

let cached: Config | null = null;

/** Lazily parse and cache the process environment config. */
export function getConfig(): Config {
  if (!cached) cached = parseConfig(process.env);
  return cached;
}

/** Test helper: reset the cached config. */
export function resetConfigCache(): void {
  cached = null;
}
