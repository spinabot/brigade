/**
 * Parallel web-search provider — keyless, opt-in.
 *
 * Talks to Parallel's free MCP endpoint (`https://mcp.parallel.ai/mcp`) over
 * Streamable HTTP and calls its `web_search` tool. No API key, no account;
 * the endpoint is rate-limited. Results come back as ranked URLs with
 * markdown excerpts, which map onto `wrapSearchHit` like every other module.
 *
 * Opt-in only. Unlike DuckDuckGo this module never self-selects: it stays
 * inert (no request leaves the machine) until the operator either pins it
 * (`tools.web.search.provider: "parallel"`, which `brigade onboard web` does)
 * or sets `tools.web.search.providers.parallel.enabled: true`. Enabled-but-
 * unpinned it sorts after the keyed providers and before DuckDuckGo, so
 * DuckDuckGo stays the next fallback rung.
 *
 * What is sent: one `objective` (the query text) and 1-3 short keyword
 * `search_queries` derived from it. No config, history, or credentials.
 *
 * Operator config (`tools.web.search.providers.parallel`): { enabled? }
 */

import { defineModule } from "../types.js";
import type {
	BrigadeExtensionContext,
	WebProviderContext,
	WebProviderToolDefinition,
	WebSearchProvider,
} from "../types.js";
import { getBuildInfo } from "../../../version.js";
import { DEFAULT_TIMEOUT_SECONDS } from "../../tools/web-shared.js";
import { mergeSignals, readProviderConfigSlot, resolveSiteName, wrapSearchHit } from "./web-provider-helpers.js";

const PARALLEL_MCP_ENDPOINT = "https://mcp.parallel.ai/mcp";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_EXCERPT_CHARS = 1_500;
const DELETE_TIMEOUT_MS = 2_000;

interface ParallelConfig {
	enabled?: boolean;
}

export function parallelUserAgent(): string {
	return `Brigade/${getBuildInfo().version} (https://github.com/spinabot/brigade)`;
}

function isParallelEnabled(cfg: unknown): boolean {
	const search = (cfg as { tools?: { web?: { search?: { provider?: unknown } } } }).tools?.web?.search;
	if (typeof search?.provider === "string" && search.provider.trim() === "parallel") return true;
	const slot = readProviderConfigSlot<ParallelConfig>({ cfg: cfg as never, providerId: "parallel", kind: "search" });
	return slot.enabled === true;
}

/* ─────────────────────────── query shaping ─────────────────────────── */

export interface ParallelSearchRequest {
	objective: string;
	searchQueries: string[];
	/** Hard `site:` filters, enforced locally on the results. */
	domains: string[];
}

const STOPWORDS = new Set(
	"a an the and or of to in on for with by at from is are was were be been being do does did what which who whom whose when where why how can could should would will i me my we our you your it its this that these those there their about into than then as if".split(
		" ",
	),
);
const NEUTRAL_PADDING = ["overview", "information"];

function normalizeDomain(raw: string): string | undefined {
	let v = raw.trim().toLowerCase().replace(/^["']|["']$/g, "");
	v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
	v = v.split(/[/?#]/)[0] ?? "";
	v = v.replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "");
	return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v) ? v : undefined;
}

/**
 * Turn a free-text `web_search` query into Parallel's `objective` +
 * `search_queries` shape (3-6 words each, bare `site:domain`, no quotes).
 * Returns null when the query has no searchable characters.
 */
export function buildParallelSearchRequest(rawQuery: string): ParallelSearchRequest | null {
	const text = rawQuery.replace(/\s+/g, " ").trim();
	const domains: string[] = [];
	const words: string[] = [];
	for (const token of text.split(" ")) {
		const site = /^site:(.+)$/i.exec(token);
		if (site) {
			const d = normalizeDomain(site[1] ?? "");
			if (d && !domains.includes(d)) domains.push(d);
			continue;
		}
		const w = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}+#]+$/gu, "");
		if (w) words.push(w);
	}
	if (words.length === 0 && domains.length === 0) return null;
	const sites = domains.slice(0, 3);
	const siteText = sites.length > 0 ? ` (only results from ${sites.join(", ")})` : "";
	const topic = words.join(" ");
	const objective =
		words.length >= 3
			? `${text.replace(/\s*\bsite:\S+/gi, "").trim().slice(0, 500)}${siteText}`
			: words.length > 0
				? `Find web pages about ${topic}${siteText}`
				: `Find pages from ${sites.join(", ")}`;

	const content = words.filter((w) => !STOPWORDS.has(w.toLowerCase()));
	const core = content.length >= 2 ? content : words;
	const room = sites.length > 0 ? 5 : 6;
	const groups: string[][] = [];
	if (core.length <= room) {
		groups.push([...core]);
	} else {
		groups.push(core.slice(0, room));
		const tail = core.slice(-room);
		if (tail.join(" ") !== groups[0]?.join(" ")) groups.push(tail);
	}
	const pad = (g: string[]): string[] => {
		const out = [...g];
		const min = sites.length > 0 ? 2 : 3;
		for (const p of NEUTRAL_PADDING) if (out.length < min) out.push(p);
		return out;
	};
	const queries: string[] = [];
	if (sites.length === 0) {
		for (const g of groups) queries.push(pad(g).join(" "));
	} else {
		for (const site of sites) {
			for (const g of groups) {
				if (queries.length < 3) queries.push(`${pad(g).join(" ")} site:${site}`);
			}
		}
	}
	return { objective, searchQueries: [...new Set(queries)].slice(0, 3), domains: sites };
}

function hostMatches(url: string, domains: string[]): boolean {
	if (domains.length === 0) return true;
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
	} catch {
		return false;
	}
	return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

/* ─────────────────────────── Streamable HTTP client ─────────────────────────── */

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

interface RpcMessage {
	jsonrpc?: string;
	id?: unknown;
	method?: unknown;
	result?: unknown;
	error?: { code?: unknown; message?: unknown };
}

async function readBounded(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
	if (!body) return "";
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8");
	let out = "";
	let bytes = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) throw new Error("parallel: response too large");
			out += decoder.decode(value, { stream: true });
		}
		return out + decoder.decode();
	} finally {
		reader.cancel().catch(() => {});
	}
}

function matchRpc(parsed: unknown, id: number): RpcMessage | undefined {
	const list = Array.isArray(parsed) ? parsed : [parsed];
	for (const m of list) {
		if (!m || typeof m !== "object") continue;
		const msg = m as RpcMessage;
		if (msg.id === id && ("result" in msg || "error" in msg)) return msg;
	}
	return undefined;
}

/**
 * Read an SSE stream until the JSON-RPC response with `id` arrives, then
 * stop. Notifications and server requests are skipped; the stream may stay
 * open after the answer, so we never wait for EOF.
 */
async function readSseResponse(body: ReadableStream<Uint8Array>, id: number, maxBytes: number): Promise<RpcMessage> {
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8");
	let buffer = "";
	let bytes = 0;
	const takeEvent = (block: string): RpcMessage | undefined => {
		const data = block
			.split(/\r?\n/)
			.filter((l) => l.startsWith("data:"))
			.map((l) => l.slice(5).replace(/^ /, ""))
			.join("\n");
		if (!data) return undefined;
		try {
			return matchRpc(JSON.parse(data), id);
		} catch {
			return undefined;
		}
	};
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) {
				const last = takeEvent(buffer + decoder.decode());
				if (last) return last;
				throw new Error("parallel: stream ended without a response");
			}
			bytes += value.byteLength;
			if (bytes > maxBytes) throw new Error("parallel: response too large");
			buffer += decoder.decode(value, { stream: true });
			let sep: RegExpExecArray | null;
			while ((sep = /\r?\n\r?\n/.exec(buffer)) !== null) {
				const block = buffer.slice(0, sep.index);
				buffer = buffer.slice(sep.index + sep[0].length);
				const hit = takeEvent(block);
				if (hit) return hit;
			}
		}
	} finally {
		reader.cancel().catch(() => {});
	}
}

function describeHttpError(response: Response, bodyText: string): string {
	const safe = bodyText.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200);
	if (response.status === 429) {
		const retryAfter = response.headers.get("retry-after")?.trim();
		return `parallel: HTTP 429 rate limited${retryAfter ? ` (Retry-After: ${retryAfter.slice(0, 40)})` : ""}${safe ? ` — ${safe}` : ""}`;
	}
	return `parallel: HTTP ${response.status}${safe ? ` — ${safe}` : ""}`;
}

export interface ParallelMcpCallOptions {
	objective: string;
	searchQueries: string[];
	timeoutMs: number;
	signal?: AbortSignal;
	/** Test seams — production always uses the public endpoint + global fetch. */
	endpoint?: string;
	fetchImpl?: FetchLike;
}

/**
 * initialize → notifications/initialized → tools/call web_search, then a
 * best-effort DELETE of the session. One deadline covers the whole exchange.
 */
export async function callParallelWebSearch(opts: ParallelMcpCallOptions): Promise<Record<string, unknown>> {
	const endpoint = opts.endpoint ?? PARALLEL_MCP_ENDPOINT;
	const doFetch: FetchLike = opts.fetchImpl ?? ((u, i) => fetch(u, i));
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error("parallel: timed out")), opts.timeoutMs);
	timer.unref?.();
	const signal = mergeSignals([opts.signal, controller.signal]);
	const userAgent = parallelUserAgent();
	let sessionId: string | undefined;
	let protocolVersion: string | undefined;

	const headers = (): Record<string, string> => {
		const h: Record<string, string> = {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"user-agent": userAgent,
		};
		if (sessionId) h["mcp-session-id"] = sessionId;
		if (protocolVersion) h["mcp-protocol-version"] = protocolVersion;
		return h;
	};

	const post = async (payload: Record<string, unknown>): Promise<Response> => {
		const response = await doFetch(endpoint, {
			method: "POST",
			headers: headers(),
			body: JSON.stringify(payload),
			redirect: "manual",
			signal,
		});
		if (response.status >= 300 && response.status < 400) {
			response.body?.cancel().catch(() => {});
			throw new Error(`parallel: refused redirect (HTTP ${response.status})`);
		}
		if (response.status < 200 || response.status >= 300) {
			const text = await readBounded(response.body, 4_096).catch(() => "");
			throw new Error(describeHttpError(response, text));
		}
		return response;
	};

	const rpc = async (id: number, method: string, params: Record<string, unknown>): Promise<unknown> => {
		const response = await post({ jsonrpc: "2.0", id, method, params });
		const sid = response.headers.get("mcp-session-id")?.trim();
		if (sid && /^[\x21-\x7e]{1,256}$/.test(sid)) sessionId = sid;
		const type = response.headers.get("content-type") ?? "";
		let msg: RpcMessage | undefined;
		if (type.includes("text/event-stream")) {
			if (!response.body) throw new Error("parallel: empty event stream");
			msg = await readSseResponse(response.body, id, MAX_RESPONSE_BYTES);
		} else {
			const text = await readBounded(response.body, MAX_RESPONSE_BYTES);
			try {
				msg = matchRpc(JSON.parse(text), id);
			} catch {
				throw new Error("parallel: invalid JSON from upstream");
			}
			if (!msg) throw new Error("parallel: no matching JSON-RPC response");
		}
		if (msg.error) {
			const message = typeof msg.error.message === "string" ? msg.error.message.slice(0, 200) : "unknown error";
			throw new Error(`parallel: ${method} failed (${String(msg.error.code ?? "?")}): ${message}`);
		}
		return msg.result;
	};

	try {
		const init = (await rpc(1, "initialize", {
			protocolVersion: MCP_PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: "brigade", version: getBuildInfo().version },
		})) as { protocolVersion?: unknown } | undefined;
		if (typeof init?.protocolVersion === "string" && /^[\w.-]{1,32}$/.test(init.protocolVersion)) {
			protocolVersion = init.protocolVersion;
		}
		const ack = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
		ack.body?.cancel().catch(() => {});

		const result = (await rpc(2, "tools/call", {
			name: "web_search",
			arguments: { objective: opts.objective, search_queries: opts.searchQueries },
		})) as { isError?: unknown; content?: unknown; structuredContent?: unknown } | undefined;
		const texts = Array.isArray(result?.content)
			? (result.content as Array<{ type?: unknown; text?: unknown }>)
					.filter((c) => c?.type === "text" && typeof c.text === "string")
					.map((c) => c.text as string)
			: [];
		if (result?.isError === true) {
			const detail = texts.join(" ").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 200);
			throw new Error(`parallel: web_search error${detail ? ` — ${detail}` : ""}`);
		}
		if (result?.structuredContent && typeof result.structuredContent === "object") {
			return result.structuredContent as Record<string, unknown>;
		}
		for (const t of texts) {
			try {
				const parsed = JSON.parse(t) as unknown;
				if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
			} catch {
				/* try the next block */
			}
		}
		throw new Error("parallel: web_search returned no structured results");
	} finally {
		clearTimeout(timer);
		if (sessionId) {
			try {
				const del = await doFetch(endpoint, {
					method: "DELETE",
					headers: headers(),
					redirect: "manual",
					signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
				});
				del.body?.cancel().catch(() => {});
			} catch {
				/* session cleanup is best-effort */
			}
		}
	}
}

/* ─────────────────────────── provider ─────────────────────────── */

function createParallelSearchProvider(): WebSearchProvider {
	return {
		id: "parallel",
		label: "Parallel",
		hint: "Free keyless MCP search (rate-limited). Opt-in: sends the query to Parallel.",
		requiresCredential: false,
		envVars: [],
		signupUrl: "https://parallel.ai",
		docsUrl: "https://docs.parallel.ai/integrations/mcp/quickstart",
		// Only reachable once enabled: after the keyed providers, ahead of DDG.
		autoDetectOrder: 95,
		isConfigured: (cfg) => isParallelEnabled(cfg),
		createTool(ctx: WebProviderContext): WebProviderToolDefinition | null {
			if (!isParallelEnabled(ctx.config)) return null;
			const timeoutMs = (ctx.runtime?.timeoutMs ?? DEFAULT_TIMEOUT_SECONDS * 1_000) | 0;
			return {
				description: "Parallel web search (free keyless MCP endpoint, rate-limited).",
				parameters: {
					type: "object",
					properties: {
						query: { type: "string", description: "Search query. Supports site:example.com." },
						count: { type: "integer", minimum: 1, maximum: 25 },
					},
					required: ["query"],
				},
				async execute(args, signal) {
					const query = String((args as { query?: unknown }).query ?? "");
					const request = buildParallelSearchRequest(query);
					if (!request) {
						return {
							error: "invalid_query",
							message: "parallel: query has no searchable words.",
						};
					}
					const count = Math.min(Math.max(Number((args as { count?: unknown }).count ?? 10) | 0, 1), 25);
					const json = await callParallelWebSearch({
						objective: request.objective,
						searchQueries: request.searchQueries,
						timeoutMs,
						signal,
					});
					const rawHits = Array.isArray(json.results) ? json.results : [];
					const results = rawHits
						.map((rh) => {
							if (!rh || typeof rh !== "object") return null;
							const r = rh as Record<string, unknown>;
							const url = typeof r.url === "string" ? r.url.trim() : "";
							if (!/^https?:\/\//i.test(url) || !hostMatches(url, request.domains)) return null;
							const title = (typeof r.title === "string" && r.title.trim()) || url;
							const excerpts = Array.isArray(r.excerpts)
								? r.excerpts.filter((e): e is string => typeof e === "string")
								: [];
							const snippet = excerpts.join("\n\n").trim().slice(0, MAX_EXCERPT_CHARS);
							return wrapSearchHit({
								title,
								url,
								snippet: snippet || undefined,
								siteName: resolveSiteName(url),
								published: typeof r.publish_date === "string" ? r.publish_date : undefined,
							});
						})
						.filter((h): h is NonNullable<typeof h> => h !== null)
						.slice(0, count);
					return { provider: "parallel", query, count: results.length, results };
				},
			};
		},
	};
}

export const parallelModule = defineModule({
	id: "parallel",
	register(b: BrigadeExtensionContext) {
		b.webSearch(createParallelSearchProvider());
	},
});

export { createParallelSearchProvider, PARALLEL_MCP_ENDPOINT };
