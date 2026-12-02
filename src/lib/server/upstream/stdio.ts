/**
 * stdio upstream transport (T-06).
 *
 * Spawns a local MCP server as a child process. Two hard rules from the PRD are
 * enforced here:
 *
 *  1. **Env hygiene:** the child receives `baseProcessEnv()` (PATH, HOME, …) plus
 *     only the variables the admin mapped in `env_refs`. The gateway's own
 *     secrets (master key, cookie secret, admin password) are never inherited — a
 *     malicious `npx` package must not be able to read them.
 *  2. **Degradation:** a missing env/secret reference marks the upstream
 *     `unconfigured` (no spawn, actionable message), and a crashing child is
 *     respawned with exponential backoff instead of taking the gateway down.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { eq } from 'drizzle-orm';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { getConfig } from '../config.ts';
import type {
	CallToolOptions,
	CallToolResult,
	GetPromptResult,
	PromptListResult,
	ReadResourceResult,
	ResourceListResult,
	ResourceTemplateListResult,
	StdioConnection,
	ToolListResult,
	UpstreamDiagnostics,
	UpstreamHandle,
	UpstreamRecord
} from './types.ts';
import {
	UnconfiguredUpstreamError,
	UpstreamCoolingDownError,
	UpstreamTransportError,
	toTransportError
} from './types.ts';
import { backoffDelayMs } from './restart.ts';
import { baseProcessEnv, describeMissing, resolveEnvRefs } from '../security/env-resolve.ts';
import { openSecret } from '../security/vault.ts';
import { redactString, redactValue } from '../security/redact.ts';
import { logger as rootLogger } from '../observability/logger.ts';
import { getDb } from '../db/index.ts';
import { secretRefs } from '../db/schema.ts';

export type StdioHandleOptions = {
	record: UpstreamRecord;
	/** Defaults to `process.env`. */
	hostEnv?: Record<string, string | undefined>;
	handshakeTimeoutMs?: number;
	/** Backoff bounds for respawn after a crash or a failed handshake. */
	restart?: { baseMs?: number; maxMs?: number };
	/** Cap for the child's stdout message buffer. */
	maxBufferSizeBytes?: number;
	onStatusChange?: (status: { kind: 'healthy' | 'down' | 'unconfigured'; reason?: string }) => void;
	logger?: ReturnType<typeof rootLogger.child>;
};

const STDERR_TAIL_LINES = 40;
const CLIENT_INFO = { name: 'mcp-gateway', version: '1.0.0' } as const;

/**
 * Neutral, writable directory for children that do not declare one.
 * Under the data dir, so it exists wherever the gateway is allowed to write and
 * contains no application files or `.env`.
 */
function defaultWorkDir(): string {
	const dir = path.join(getConfig().dataDir, 'workdir');
	try {
		mkdirSync(dir, { recursive: true });
	} catch {
		// if it cannot be created the spawn will fail with a clearer error
	}
	return dir;
}

/** Open a `secret:<name>` reference against the vault (T-05). */
export function openSecretByName(name: string): string | undefined {
	const row = getDb().select().from(secretRefs).where(eq(secretRefs.name, name)).get();
	if (!row) return undefined;
	return openSecret({ cipher: row.cipher, iv: row.iv, tag: row.tag, keyVer: row.keyVer });
}

/** Race a promise against a timeout (shared by transports and health probes). */
export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(message)), ms);
			})
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function connectStdio(options: StdioHandleOptions): Promise<UpstreamHandle> {
	const { record } = options;
	const log = (options.logger ?? rootLogger).child({
		component: 'upstream-stdio',
		slug: record.slug
	});
	const connection = record.connection as StdioConnection;
	const handshakeTimeoutMs = options.handshakeTimeoutMs ?? Math.min(record.timeoutMs, 20_000);

	if (typeof connection?.command !== 'string' || connection.command.length === 0) {
		throw new UnconfiguredUpstreamError(record.slug, 'no command configured');
	}

	const resolved = resolveEnvRefs(record.envRefs, {
		readEnv: (name) => (options.hostEnv ?? process.env)[name],
		openSecret: openSecretByName
	});
	if (resolved.missing.length > 0) {
		const reason = describeMissing(resolved.missing);
		options.onStatusChange?.({ kind: 'unconfigured', reason });
		throw new UnconfiguredUpstreamError(record.slug, reason);
	}

	const env: Record<string, string> = {
		...baseProcessEnv(options.hostEnv ?? process.env),
		...resolved.values
	};

	// Never inherit the gateway's own working directory. A child started in the app
	// directory re-reads the gateway's `.env` from disk — bun does this automatically
	// — which hands any upstream package `MCPGW_MASTER_KEY` no matter how carefully
	// the spawned environment is filtered. Upstreams that genuinely need a project
	// directory set `cwd` explicitly.
	const workDir = connection.cwd ? path.resolve(connection.cwd) : defaultWorkDir();

	const stderrTail: string[] = [];
	let stderrBuffer = '';
	/**
	 * Reference to the current child process. The SDK clears its own reference at
	 * the start of `close()` and only escalates after a 2 s *unref'd* timer, so we
	 * keep our own handle and guarantee the process is really gone (an orphaned
	 * `npx` per reconnect would exhaust the box).
	 */
	let child: ChildLike | undefined;
	let client: Client | undefined;
	let lastTransport: StdioClientTransport | undefined;
	/**
	 * Spawn generation. The SDK fires `onclose` for a transport it has already
	 * replaced; without this guard a stale close would push the restart backoff
	 * forward and make the next call wait for a crash that already recovered.
	 */
	let generation = 0;
	let connected = false;
	let closing = false;
	/** Concurrent callers share one spawn; without this a dead upstream forks N children. */
	let spawnPromise: Promise<void> | undefined;
	let spawnCount = 0;
	let consecutiveFailures = 0;
	let coolingUntil = 0;
	let inFlight = 0;
	let lastError: string | undefined;
	let meta: Pick<UpstreamDiagnostics, 'serverInfo' | 'capabilities' | 'toolsCount'> = {};

	function noteStderr(chunk: string): void {
		stderrBuffer += chunk;
		const lines = stderrBuffer.split('\n');
		stderrBuffer = lines.pop() ?? '';
		for (const line of lines) {
			if (!line.trim()) continue;
			stderrTail.push(redactString(line.slice(0, 500)));
			while (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
		}
	}

	function attachStderr(transport: StdioClientTransport): void {
		const stream = (transport as unknown as { stderr?: unknown }).stderr as
			ReadableStream<Uint8Array> | NodeJS.ReadableStream | undefined;
		if (!stream) return;
		if (typeof (stream as ReadableStream).getReader === 'function') {
			void (async () => {
				const reader = (stream as ReadableStream<Uint8Array>).getReader();
				const decoder = new TextDecoder();
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						noteStderr(decoder.decode(value, { stream: true }));
					}
				} catch {
					/* child closed stderr */
				} finally {
					reader.releaseLock();
				}
			})();
			return;
		}
		(stream as NodeJS.ReadableStream).on?.('data', (chunk: Buffer) => noteStderr(chunk.toString()));
	}

	async function spawn(): Promise<void> {
		// Claim the generation first: the previous transport may still fire onclose
		// while this one is connecting, and that stale event must not be honoured.
		const myGeneration = ++generation;
		const transport = new StdioClientTransport({
			command: connection.command,
			args: connection.args ?? [],
			env,
			cwd: workDir,
			stderr: 'pipe',
			maxBufferSize: options.maxBufferSizeBytes ?? 10 * 1024 * 1024
		});
		const nextClient = new Client(CLIENT_INFO, { capabilities: {} });

		// Compact by design: the health monitor reports state transitions, so this
		// fires per failed probe and must not dump a stack every time.
		transport.onerror = (error: Error) => {
			log.debug(
				{ code: (error as Error & { code?: string }).code, message: redactString(error.message) },
				'upstream transport error'
			);
		};
		transport.onclose = () => {
			if (myGeneration !== generation) return; // a replaced transport closing late
			const wasConnected = connected;
			connected = false;
			if (closing || !wasConnected) return;
			consecutiveFailures += 1;
			const retryAfterMs = backoffDelayMs(consecutiveFailures, options.restart);
			coolingUntil = Date.now() + retryAfterMs;
			lastError = 'connection closed (child process exited?)';
			log.error({ retryAfterMs, spawnCount }, 'upstream connection lost');
			options.onStatusChange?.({ kind: 'down', reason: lastError });
		};

		child = readChild(transport);
		lastTransport = transport;
		attachStderr(transport);
		spawnCount += 1;

		try {
			await withTimeout(
				nextClient.connect(transport),
				handshakeTimeoutMs,
				`handshake timed out after ${handshakeTimeoutMs}ms`
			);
		} catch (error) {
			await safeClose(nextClient, transport);
			client = undefined;
			connected = false;
			const message = redactString(
				`failed to start "${connection.command} ${(connection.args ?? []).join(' ')}".exit: ${(error as Error).message}`
			);
			lastError = message;
			throw new UpstreamTransportError(record.slug, message, true);
		}

		// close() may have landed while the handshake was in flight; never publish a
		// client that the handle has already been asked to abandon.
		if (closing) {
			await safeClose(nextClient, transport);
			client = undefined;
			connected = false;
			throw new UpstreamTransportError(record.slug, 'handle is closed');
		}

		client = nextClient;
		connected = true;
		consecutiveFailures = 0;
		coolingUntil = 0;
		lastError = undefined;
		const version = nextClient.getServerVersion();
		meta = {
			...meta,
			serverInfo: version ? { name: version.name, version: version.version } : undefined,
			capabilities: (nextClient.getServerCapabilities() ?? {}) as Record<string, unknown>
		};
		log.info(
			{ server: version?.name, version: version?.version, spawnCount },
			'upstream connected'
		);
		options.onStatusChange?.({ kind: 'healthy' });
	}

	async function safeClose(
		target: Client | undefined,
		transport?: StdioClientTransport
	): Promise<void> {
		try {
			await target?.close();
		} catch {
			/* closing is best-effort; the child is usually already gone */
		}
		await ensureChildGone(transport);
	}

	/** Escalate SIGTERM → SIGKILL until the child is actually reaped. */
	async function ensureChildGone(transport?: StdioClientTransport): Promise<void> {
		// Prefer the child that belongs to the transport we are closing: `child`
		// may already point at a newer spawn when close() races a reconnect.
		const proc = readChild(transport) ?? child;
		if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
		try {
			proc.kill('SIGTERM');
		} catch {
			return;
		}
		const deadline = Date.now() + 1_000;
		while (Date.now() < deadline) {
			if (proc.exitCode !== null || proc.signalCode !== null) return;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		log.warn({ pid: proc.pid }, 'child ignored SIGTERM, sending SIGKILL');
		try {
			proc.kill('SIGKILL');
		} catch {
			/* already gone */
		}
	}

	function active(): Client {
		if (!client || !connected) throw new UpstreamTransportError(record.slug, 'not connected');
		return client;
	}

	/**
	 * Reap a client before replacing it. The SDK clears its own transport on close
	 * without guaranteeing that our `onclose` ran first, so a stale client can
	 * outlive `connected === true`; the child behind it must still be killed or
	 * every reconnect leaks an `npx` wrapper.
	 */
	async function discardClient(): Promise<void> {
		const staleClient = client;
		const staleTransport = lastTransport;
		client = undefined;
		connected = false;
		if (staleClient || staleTransport) await safeClose(staleClient, staleTransport);
	}

	/**
	 * Every request path self-heals: a child that died between calls is respawned
	 * (subject to the restart backoff), so a crash costs one delayed call instead of
	 * an upstream that stays broken until an admin intervenes.
	 */
	async function ready(): Promise<Client> {
		await handle.ensureAlive();
		try {
			return active();
		} catch {
			// `onclose` can land between ensureAlive() and active(); one recycle is
			// enough to turn that race into a slow call instead of a hard failure.
			await handle.ensureAlive();
			return active();
		}
	}

	const handle: UpstreamHandle = {
		slug: record.slug,
		transport: 'stdio',
		get connected() {
			return connected;
		},
		get inFlight() {
			return inFlight;
		},

		async ensureAlive() {
			if (closing) throw new UpstreamTransportError(record.slug, 'handle is closed');
			// `connected` is only our cached view. The SDK clears `client.transport`
			// when it closes, and if our onclose is missed the flag stays true — the
			// dead client would then be reused forever with "Not connected".
			if (connected && client?.transport) return;
			if (Date.now() < coolingUntil) {
				throw new UpstreamCoolingDownError(record.slug, coolingUntil - Date.now());
			}
			// Concurrent callers must share one spawn: ten requests hitting a dead
			// upstream used to fork ten children and leak all but the last.
			spawnPromise ??= (async () => {
				await discardClient();
				await spawn();
			})().finally(() => {
				spawnPromise = undefined;
			});
			await spawnPromise;
		},

		async close(closeOptions = {}) {
			closing = true;
			const deadline = Date.now() + (closeOptions.graceMs ?? 0);
			while (inFlight > 0 && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			const closingTransport = lastTransport;
			await safeClose(client, closingTransport);
			client = undefined;
			connected = false;
			log.info({ spawnCount, inFlightAtClose: inFlight }, 'upstream closed');
		},

		diagnostics() {
			return {
				...meta,
				stderrTail: [...stderrTail],
				spawnCount,
				lastError
			};
		},

		client: active,

		async listTools(listOptions = {}): Promise<ToolListResult> {
			const result = await (
				await ready()
			).listTools(undefined, {
				timeout: listOptions.timeoutMs ?? record.timeoutMs
			});
			meta = { ...meta, toolsCount: result.tools.length };
			return {
				tools: result.tools as unknown as ToolListResult['tools'],
				nextCursor: result.nextCursor
			};
		},

		async callTool(name, arguments_, callOptions: CallToolOptions = {}): Promise<CallToolResult> {
			const connection_ = await ready();
			inFlight += 1;
			try {
				const result = await connection_.callTool({ name, arguments: arguments_ }, undefined, {
					timeout: callOptions.timeoutMs ?? record.timeoutMs,
					signal: callOptions.signal,
					resetTimeoutOnProgress: true,
					// the SDK hands the progress fields over directly (no .params wrapper)
					onprogress: callOptions.onProgress
						? (progress) =>
								callOptions.onProgress?.({
									progress: progress.progress,
									total: progress.total,
									message: progress.message
								})
						: undefined
				});
				return result as CallToolResult;
			} catch (error) {
				// timeouts and cancellations stay non-retryable (see toTransportError)
				throw toTransportError(record.slug, error);
			} finally {
				inFlight -= 1;
			}
		},

		async listResources(listOptions = {}): Promise<ResourceListResult> {
			const result = await (
				await ready()
			).listResources(undefined, {
				timeout: listOptions.timeoutMs ?? record.timeoutMs
			});
			return {
				resources: result.resources as unknown as ResourceListResult['resources'],
				nextCursor: result.nextCursor
			};
		},

		async listResourceTemplates(listOptions = {}): Promise<ResourceTemplateListResult> {
			const result = await (
				await ready()
			).listResourceTemplates(undefined, {
				timeout: listOptions.timeoutMs ?? record.timeoutMs
			});
			return {
				resourceTemplates:
					result.resourceTemplates as unknown as ResourceTemplateListResult['resourceTemplates'],
				nextCursor: result.nextCursor
			};
		},

		async readResource(uri, readOptions = {}): Promise<ReadResourceResult> {
			const result = await (
				await ready()
			).readResource({ uri }, { timeout: readOptions.timeoutMs ?? record.timeoutMs });
			return { contents: result.contents as unknown[] };
		},

		async listPrompts(listOptions = {}): Promise<PromptListResult> {
			const result = await (
				await ready()
			).listPrompts(undefined, {
				timeout: listOptions.timeoutMs ?? record.timeoutMs
			});
			return {
				prompts: result.prompts as unknown as PromptListResult['prompts'],
				nextCursor: result.nextCursor
			};
		},

		async getPrompt(name, arguments_, getOptions = {}): Promise<GetPromptResult> {
			// MCP prompt arguments are string-valued; we pass the client payload
			// through and let the upstream's own schema reject anything invalid.
			const result = await (
				await ready()
			).getPrompt(
				{ name, arguments: arguments_ as Record<string, string> | undefined },
				{
					timeout: getOptions.timeoutMs ?? record.timeoutMs
				}
			);
			return { description: result.description, messages: result.messages as unknown[] };
		},

		async ping(timeoutMs) {
			const started = Date.now();
			await withTimeout(
				(await ready()).ping({ timeout: timeoutMs }),
				timeoutMs + 500,
				`ping timed out after ${timeoutMs}ms`
			);
			return { latencyMs: Date.now() - started };
		}
	};

	await handle.ensureAlive();
	return handle;
}

/** Minimal shape of a spawned child, as exposed (privately) by the SDK transport. */
type ChildLike = {
	pid?: number;
	exitCode: number | null;
	signalCode: number | string | null;
	kill: (signal?: NodeJS.Signals | number) => boolean;
};

function readChild(transport?: StdioClientTransport): ChildLike | undefined {
	if (!transport) return undefined;
	return (transport as unknown as { _process?: ChildLike })._process;
}

/** Redacted snapshot for the dashboard / API responses. */
export function redactDiagnostics(value: UpstreamDiagnostics): UpstreamDiagnostics {
	return redactValue(value, { maxDepth: 4 }) as UpstreamDiagnostics;
}
