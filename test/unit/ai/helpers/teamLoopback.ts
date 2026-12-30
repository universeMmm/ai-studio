/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createServer, type Server, type ServerResponse } from 'node:http';
import { Agent, fetch as transportFetch } from 'undici';
import { hasKey } from '../../../../src/vs/base/common/types.js';

type Tool = { tool: string; input: Record<string, unknown> };
export type TeamReply = ({ text: string } | Tool | { tools: Tool[] } | { status: number }) & { beforeReply?: () => Promise<void> };
type Provider = 'openai' | 'anthropic';
type TeamRequest = { provider: Provider; model: string; body: Record<string, unknown>; authorized: boolean; receivedAt: number };

/** Read the actual wire messages. Anthropic also puts tool results in user
 * messages, so only plain text and top-level text blocks count as prompts. */
export function loopbackUserPrompts({ body }: TeamRequest): string[] {
	const prompts: string[] = [];
	if (!Array.isArray(body.messages)) { return prompts; }
	for (const message of body.messages) {
		if (message?.role !== 'user') { continue; }
		if (typeof message.content === 'string') {
			prompts.push(message.content);
		} else if (Array.isArray(message.content)) {
			const text: string[] = [];
			for (const block of message.content) {
				if (block?.type === 'text' && typeof block.text === 'string') { text.push(block.text); }
			}
			if (text.length) { prompts.push(text.join('')); }
		}
	}
	return prompts;
}

function stream(res: ServerResponse, provider: Provider, reply: Exclude<TeamReply, { status: number }>, id: string): void {
	res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
	const send = (event: object) => res.write('data: ' + JSON.stringify(event) + '\n\n');
	const tools = hasKey(reply, { tools: true }) ? reply.tools : hasKey(reply, { tool: true }) ? [reply] : undefined;
	if (provider === 'openai') {
		const chunk = (delta: object, finish_reason: string | null = null) => send({ choices: [{ index: 0, delta, finish_reason }] });
		for (const [index, call] of tools?.entries() ?? []) {
			chunk({ tool_calls: [{ index, id: id + '_' + index, type: 'function', function: { name: call.tool, arguments: '' } }] });
			chunk({ tool_calls: [{ index, function: { arguments: JSON.stringify(call.input) } }] });
		}
		if (hasKey(reply, { text: true })) {
			chunk({ content: reply.text });
		}
		chunk({}, tools ? 'tool_calls' : 'stop');
		res.end('data: [DONE]\n\n');
	} else {
		send({ type: 'message_start', message: { role: 'assistant', content: [] } });
		for (const [index, call] of tools?.entries() ?? []) {
			send({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: id + '_' + index, name: call.tool, input: {} } });
			send({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } });
			send({ type: 'content_block_stop', index });
		}
		if (hasKey(reply, { text: true })) {
			send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
			send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text } });
			send({ type: 'content_block_stop', index: 0 });
		}
		send({ type: 'message_delta', delta: { stop_reason: tools ? 'tool_use' : 'end_turn' } });
		send({ type: 'message_stop' });
		res.end();
	}
}

/** Two local origins with separate synthetic credentials. Callers opt in to
 * the restricted fetch adapter and restore the test bootstrap's fetch in finally. */
export async function createTeamLoopback() {
	const requests: TeamRequest[] = [];
	const replies = new Map<string, TeamReply[]>();
	const servers: Server[] = [];
	const dispatcher = new Agent();

	async function listen(provider: Provider): Promise<string> {
		const path = provider === 'openai' ? '/v1/chat/completions' : '/v1/messages';
		const server = createServer(async (req, res) => {
			const fail = (status: number) => {
				res.writeHead(status, { 'Content-Type': 'application/json' });
				res.end('{"error":{"message":"Loopback request rejected"}}');
			};
			if (req.method !== 'POST' || req.url !== path) { req.resume(); return fail(404); }
			try {
				let raw = '';
				req.setEncoding('utf8');
				for await (const piece of req) {
					raw += piece;
					if (raw.length > 8 * 1024 * 1024) { return fail(413); }
				}
				const body: Record<string, unknown> = JSON.parse(raw);
				if (!body || typeof body.model !== 'string' || !body.model || body.stream !== true || !Array.isArray(body.messages)) {
					return fail(400);
				}
				const authorized = provider === 'openai'
					? req.headers.authorization === 'Bearer demo-openai' && req.headers['x-api-key'] === undefined
					: req.headers['x-api-key'] === 'demo-anthropic' && req.headers.authorization === undefined;
				requests.push({ provider, model: body.model, body, authorized, receivedAt: performance.now() });
				if (!authorized) { return fail(401); }
				const reply = replies.get(body.model)?.shift();
				if (!reply) { return fail(404); }
				const id = 'call_' + requests.length;
				await reply.beforeReply?.();
				if (hasKey(reply, { status: true })) { return fail(reply.status); }
				stream(res, provider, reply, id);
			} catch {
				if (res.headersSent) { res.destroy(); }
				else { fail(400); }
			}
		});
		server.setTimeout(5_000);
		await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
		servers.push(server);
		const address = server.address();
		if (!address || typeof address === 'string') { throw new Error('Missing loopback port'); }
		return 'http://127.0.0.1:' + address.port + '/v1';
	}

	async function close(): Promise<void> {
		await Promise.all([dispatcher.destroy(), ...servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
			server.close(error => error ? reject(error) : resolve());
			server.closeAllConnections();
		}))]);
	}

	try {
		const openai = await listen('openai');
		const anthropic = await listen('anthropic');
		const origins = new Set([new URL(openai).origin, new URL(anthropic).origin]);
		const fetch = (async (input, init) => {
			const url = new URL(String(input));
			if (!origins.has(url.origin) || url.protocol !== 'http:' || url.username || url.password) {
				throw new Error('Only the two loopback servers may be requested');
			}
			return transportFetch(url.href, { ...init as Parameters<typeof transportFetch>[1], dispatcher, redirect: 'error', credentials: 'omit' });
		}) as typeof globalThis.fetch;
		return {
			openai, anthropic, requests, fetch, close,
			enqueue(model: string, ...responses: TeamReply[]): void {
				replies.set(model, [...replies.get(model) ?? [], ...responses]);
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}
