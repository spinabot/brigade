/**
 * Tests for the Parallel provider — opt-in gating, query shaping, and the
 * Streamable HTTP client against a local receiver that records every request.
 */

import { strict as assert } from "node:assert";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";

import { BrigadeExtensionRegistry } from "../registry.js";
import { BUNDLED_MODULES } from "./index.js";
import {
	buildParallelSearchRequest,
	callParallelWebSearch,
	createParallelSearchProvider,
	parallelUserAgent,
} from "./parallel.js";

interface Captured {
	method: string;
	userAgent?: string;
	authorization?: string;
	sessionId?: string;
	rpcMethod?: string;
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown> | null) => void;

let server: Server;
let endpoint = "";
let captured: Captured[] = [];
let handler: Handler = () => {};

const SEARCH_JSON = {
	search_id: "search_test",
	session_id: "session_test",
	results: [
		{ url: "https://nodejs.org/en/about/previous-releases", title: "Node.js Releases", publish_date: null, excerpts: ["Major versions enter Current release status."] },
		{ url: "https://docs.example.org/page", title: null, excerpts: ["Second hit"] },
		{ url: "javascript:alert(1)", title: "bad", excerpts: [] },
	],
};

function sse(res: ServerResponse, status = 200, sessionId?: string): void {
	const headers: Record<string, string> = { "content-type": "text/event-stream" };
	if (sessionId) headers["mcp-session-id"] = sessionId;
	res.writeHead(status, headers);
}

function event(payload: unknown): string {
	return `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** Happy-path MCP server: SSE replies, a session id, and the call stream left open. */
const happy: Handler = (req, res, body) => {
	if (req.method === "DELETE") {
		res.writeHead(200).end();
		return;
	}
	if (body?.method === "initialize") {
		sse(res, 200, "sess-1");
		res.end(event({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }));
		return;
	}
	if (body?.method === "notifications/initialized") {
		res.writeHead(202).end();
		return;
	}
	if (body?.method === "tools/call") {
		sse(res);
		res.write(event({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } }));
		const reply = event({
			jsonrpc: "2.0",
			id: body.id,
			result: { content: [{ type: "text", text: JSON.stringify(SEARCH_JSON) }], isError: false },
		});
		// Split one event across writes and never end the stream.
		res.write(reply.slice(0, 40));
		setTimeout(() => res.write(reply.slice(40)), 20);
		return;
	}
	res.writeHead(400).end();
};

before(async () => {
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			let body: Record<string, unknown> | null = null;
			try {
				body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : null;
			} catch {
				body = null;
			}
			captured.push({
				method: req.method ?? "",
				userAgent: req.headers["user-agent"],
				authorization: req.headers.authorization,
				sessionId: req.headers["mcp-session-id"] as string | undefined,
				rpcMethod: typeof body?.method === "string" ? body.method : undefined,
			});
			handler(req, res, body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

after(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
	captured = [];
	handler = happy;
});

function assertIdentity(): void {
	const ua = parallelUserAgent();
	assert.match(ua, /^Brigade\/\d+\.\d+\.\d+\S* \(https:\/\/github\.com\/spinabot\/brigade\)$/);
	assert.ok(captured.length > 0);
	for (const c of captured) {
		assert.equal(c.userAgent, ua, `${c.method} ${c.rpcMethod ?? ""} carries the Brigade User-Agent`);
		assert.equal(c.authorization, undefined, "no auth header");
	}
}

describe("createParallelSearchProvider — opt-in gating", () => {
	const p = createParallelSearchProvider();

	it("is inert on a clean config", () => {
		assert.equal(p.id, "parallel");
		assert.equal(p.requiresCredential, false);
		assert.equal(p.isConfigured({} as never, {} as never), false);
		assert.equal(p.createTool({ config: {} as never, env: {}, workspaceDir: "/tmp" }), null);
	});

	it("turns on when pinned or enabled", () => {
		const pinned = { tools: { web: { search: { provider: "parallel" } } } } as never;
		const enabled = { tools: { web: { search: { providers: { parallel: { enabled: true } } } } } } as never;
		assert.equal(p.isConfigured(pinned, {}), true);
		assert.equal(p.isConfigured(enabled, {}), true);
		assert.ok(p.createTool({ config: enabled, env: {}, workspaceDir: "/tmp" }));
	});
});

describe("bundled registry — defaults and explicit choices", () => {
	function bundled(): BrigadeExtensionRegistry {
		const r = new BrigadeExtensionRegistry();
		const ctx = r.context({ agentId: "test", workspaceDir: "/tmp", cwd: "/tmp", config: {} as never, moduleConfig: undefined });
		for (const m of BUNDLED_MODULES) {
			try {
				m.register(ctx);
			} catch {
				/* channel modules may need runtime deps */
			}
		}
		return r;
	}
	const enabled = { tools: { web: { search: { providers: { parallel: { enabled: true } } } } } } as never;

	it("clean install keeps DuckDuckGo and leaves Parallel out of the chain", () => {
		const r = bundled();
		assert.equal(r.resolveActiveWebSearchProvider({} as never, {})?.id, "duckduckgo");
		assert.ok(!r.listWebSearchFallbackChain({} as never, {}).some((p) => p.id === "parallel"));
	});

	it("enabled: Parallel first, DuckDuckGo still the fallback", () => {
		const r = bundled();
		assert.equal(r.resolveActiveWebSearchProvider(enabled, {})?.id, "parallel");
		const chain = r.listWebSearchFallbackChain(enabled, {}).map((p) => p.id);
		assert.deepEqual(chain.slice(-2), ["parallel", "duckduckgo"]);
	});

	it("a keyed provider still wins over enabled Parallel", () => {
		const r = bundled();
		assert.equal(r.resolveActiveWebSearchProvider(enabled, { BRAVE_API_KEY: "k" })?.id, "brave");
	});

	it("a DuckDuckGo pin is untouched", () => {
		const r = bundled();
		const cfg = { tools: { web: { search: { provider: "duckduckgo", providers: { parallel: { enabled: true } } } } } } as never;
		assert.equal(r.resolveActiveWebSearchProvider(cfg, {})?.id, "duckduckgo");
		assert.deepEqual(r.listWebSearchFallbackChain(cfg, {}), []);
	});

	it("allow-list naming only parallel still builds no tool until enabled", () => {
		const r = bundled();
		const cfg = { tools: { web: { search: { allow: ["parallel"] } } } } as never;
		const p = r.resolveActiveWebSearchProvider(cfg, {});
		assert.equal(p?.createTool({ config: cfg, env: {}, workspaceDir: "/tmp" }) ?? null, null);
		const both = { tools: { web: { search: { allow: ["parallel"], providers: { parallel: { enabled: true } } } } } } as never;
		assert.equal(r.resolveActiveWebSearchProvider(both, {})?.id, "parallel");
		assert.ok(r.lookupWebSearchProviderById("parallel", both));
		const denied = { tools: { web: { search: { deny: ["parallel"], providers: { parallel: { enabled: true } } } } } } as never;
		assert.equal(r.lookupWebSearchProviderById("parallel", denied), null);
	});
});

describe("buildParallelSearchRequest", () => {
	const words = (q: string) => q.split(" ").length;

	it("one word gets neutral padding", () => {
		const r = buildParallelSearchRequest("kubernetes");
		assert.deepEqual(r?.searchQueries, ["kubernetes overview information"]);
		assert.equal(r?.objective, "Find web pages about kubernetes");
	});

	it("two words", () => {
		assert.deepEqual(buildParallelSearchRequest("rust borrowck")?.searchQueries, ["rust borrowck overview"]);
	});

	it("site-only", () => {
		const r = buildParallelSearchRequest("site:https://www.Example.com/docs/x");
		assert.deepEqual(r?.domains, ["example.com"]);
		assert.deepEqual(r?.searchQueries, ["overview information site:example.com"]);
		assert.equal(r?.objective, "Find pages from example.com");
	});

	it("full question keeps intent in the objective", () => {
		const r = buildParallelSearchRequest("What is the latest LTS version of Node.js?");
		assert.equal(r?.objective, "What is the latest LTS version of Node.js?");
		assert.deepEqual(r?.searchQueries, ["latest LTS version Node.js"]);
	});

	it("long restricted query", () => {
		const r = buildParallelSearchRequest(
			"how do I configure retries and exponential backoff for failed webhook deliveries in production site:docs.github.com",
		);
		assert.deepEqual(r?.domains, ["docs.github.com"]);
		assert.ok(r && r.searchQueries.length >= 1 && r.searchQueries.length <= 3);
		for (const q of r?.searchQueries ?? []) {
			assert.ok(words(q) >= 3 && words(q) <= 6, q);
			assert.match(q, /site:docs\.github\.com$/);
			assert.doesNotMatch(q, /["/]/);
		}
		assert.doesNotMatch(r?.objective ?? "", /site:/);
	});

	it("rejects blank and punctuation-only input", () => {
		assert.equal(buildParallelSearchRequest("   "), null);
		assert.equal(buildParallelSearchRequest("?!... --"), null);
	});

	it("never adds recency or news intent", () => {
		for (const q of ["kubernetes", "rust borrowck", "site:example.com"]) {
			const r = buildParallelSearchRequest(q);
			assert.doesNotMatch(JSON.stringify(r), /news|latest|recent|20\d\d|today/i);
		}
	});
});

describe("callParallelWebSearch — Streamable HTTP", () => {
	it("full exchange: SSE, split events, open stream, session DELETE", async () => {
		const started = Date.now();
		const json = await callParallelWebSearch({ objective: "o", searchQueries: ["a b c"], timeoutMs: 5_000, endpoint });
		assert.ok(Date.now() - started < 3_000, "did not wait for EOF");
		assert.equal((json.results as unknown[]).length, 3);
		assert.deepEqual(
			captured.map((c) => `${c.method}:${c.rpcMethod ?? ""}`),
			["POST:initialize", "POST:notifications/initialized", "POST:tools/call", "DELETE:"],
		);
		assert.equal(captured[0]?.sessionId, undefined);
		for (const c of captured.slice(1)) assert.equal(c.sessionId, "sess-1");
		assertIdentity();
	});

	it("plain JSON responses work too", async () => {
		handler = (req, res, body) => {
			if (body?.method === "notifications/initialized") return void res.writeHead(202).end();
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify(
					body?.method === "initialize"
						? { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }
						: { jsonrpc: "2.0", id: body?.id, result: { structuredContent: SEARCH_JSON } },
				),
			);
		};
		const json = await callParallelWebSearch({ objective: "o", searchQueries: ["a b c"], timeoutMs: 5_000, endpoint });
		assert.equal(json.search_id, "search_test");
		assert.ok(!captured.some((c) => c.method === "DELETE"), "no session, no DELETE");
		assertIdentity();
	});

	it("429 surfaces Retry-After (feeds the tool's rate-limit cooldown) and still DELETEs", async () => {
		handler = (req, res, body) => {
			if (req.method === "DELETE") return void res.writeHead(200).end();
			if (body?.method === "initialize") {
				sse(res, 200, "sess-2");
				return void res.end(event({ jsonrpc: "2.0", id: body.id, result: {} }));
			}
			if (body?.method === "notifications/initialized") return void res.writeHead(202).end();
			res.writeHead(429, { "retry-after": "30" }).end("slow down");
		};
		await assert.rejects(
			callParallelWebSearch({ objective: "o", searchQueries: ["a b c"], timeoutMs: 5_000, endpoint }),
			/HTTP 429 rate limited \(Retry-After: 30\)/,
		);
		assert.equal(captured.filter((c) => c.method === "POST" && c.rpcMethod === "tools/call").length, 1, "no retry storm");
		assert.equal(captured.at(-1)?.method, "DELETE");
		assertIdentity();
	});

	it("JSON-RPC error and tool isError reject", async () => {
		handler = (req, res, body) => {
			if (req.method === "DELETE") return void res.writeHead(200).end();
			if (body?.method === "notifications/initialized") return void res.writeHead(202).end();
			sse(res, 200, "sess-3");
			res.end(
				event(
					body?.method === "initialize"
						? { jsonrpc: "2.0", id: body.id, result: {} }
						: { jsonrpc: "2.0", id: body?.id, result: { isError: true, content: [{ type: "text", text: "bad args" }] } },
				),
			);
		};
		await assert.rejects(callParallelWebSearch({ objective: "o", searchQueries: ["a"], timeoutMs: 5_000, endpoint }), /web_search error — bad args/);
		handler = (req, res, body) => {
			sse(res);
			res.end(event({ jsonrpc: "2.0", id: body?.id, error: { code: -32600, message: "nope" } }));
		};
		await assert.rejects(callParallelWebSearch({ objective: "o", searchQueries: ["a"], timeoutMs: 5_000, endpoint }), /initialize failed \(-32600\): nope/);
		assertIdentity();
	});

	it("malformed body, early EOF and redirects reject", async () => {
		handler = (_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{not json");
		};
		await assert.rejects(callParallelWebSearch({ objective: "o", searchQueries: ["a"], timeoutMs: 5_000, endpoint }), /invalid JSON/);
		handler = (_req, res) => {
			sse(res);
			res.end("data: {garbage\n\n");
		};
		await assert.rejects(callParallelWebSearch({ objective: "o", searchQueries: ["a"], timeoutMs: 5_000, endpoint }), /stream ended/);
		handler = (_req, res) => res.writeHead(302, { location: "http://169.254.169.254/" }).end();
		await assert.rejects(callParallelWebSearch({ objective: "o", searchQueries: ["a"], timeoutMs: 5_000, endpoint }), /refused redirect/);
		assert.ok(captured.every((c) => c.method === "POST"), "redirect not followed");
		assertIdentity();
	});

	it("deadline bounds a server that never answers, then DELETEs", async () => {
		handler = (req, res, body) => {
			if (req.method === "DELETE") return void res.writeHead(200).end();
			if (body?.method === "initialize") {
				sse(res, 200, "sess-4");
				return void res.end(event({ jsonrpc: "2.0", id: body.id, result: {} }));
			}
			if (body?.method === "notifications/initialized") return void res.writeHead(202).end();
			sse(res);
			res.write(": keepalive\n\n");
		};
		const started = Date.now();
		await assert.rejects(callParallelWebSearch({ objective: "o", searchQueries: ["a"], timeoutMs: 400, endpoint }));
		assert.ok(Date.now() - started < 3_000);
		assert.equal(captured.at(-1)?.method, "DELETE");
		assertIdentity();
	});

	it("caller cancellation aborts", async () => {
		handler = () => {};
		const ctl = new AbortController();
		setTimeout(() => ctl.abort(new Error("cancelled")), 100);
		await assert.rejects(callParallelWebSearch({ objective: "o", searchQueries: ["a"], timeoutMs: 5_000, endpoint, signal: ctl.signal }));
		server.closeAllConnections();
	});

	it("unreachable network (e.g. a dead proxy port) rejects cleanly", async () => {
		await assert.rejects(
			callParallelWebSearch({ objective: "o", searchQueries: ["a"], timeoutMs: 2_000, endpoint: "http://127.0.0.1:9/mcp" }),
		);
	});
});

describe("provider execute — local validation", () => {
	it("punctuation-only input returns invalid_query without any request", async () => {
		const enabled = { tools: { web: { search: { providers: { parallel: { enabled: true } } } } } } as never;
		const tool = createParallelSearchProvider().createTool({ config: enabled, env: {}, workspaceDir: "/tmp" });
		const out = await tool?.execute({ query: "?!?" });
		assert.equal(out?.error, "invalid_query");
		assert.equal(captured.length, 0);
	});
});
