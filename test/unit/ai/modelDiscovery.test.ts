/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import { createServer, type RequestListener, type Server } from 'node:http';
import { fetch as transportFetch } from 'undici';
import { discoverModels, ModelDiscoveryError } from '../../../src/vs/platform/ai/common/modelDiscovery.js';
import { probeModelCapability, ModelProbeError } from '../../../src/vs/platform/ai/common/modelCapabilityProbe.js';

async function listen(server: Server): Promise<string> {
	await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	return 'http://127.0.0.1:' + address.port;
}

async function close(server: Server): Promise<void> {
	server.closeAllConnections();
	await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function fixture(handler: RequestListener, run: (origin: string) => Promise<void>): Promise<void> {
	const server = createServer(handler);
	const origin = await listen(server);
	const originalFetch = globalThis.fetch;
	globalThis.fetch = ((input, init) => {
		assert.equal(new URL(String(input)).origin, origin, 'only the fixture origin may be requested');
		assert.equal(init?.redirect, 'error');
		assert.equal(init?.credentials, 'omit');
		return transportFetch(input as string, init as Parameters<typeof transportFetch>[1]);
	}) as typeof fetch;
	try { await run(origin); }
	finally { globalThis.fetch = originalFetch; await close(server); }
}

suite('Model discovery', () => {
	test('only unambiguous declared context lengths survive discovery and duplicate rows across pages', async () => {
		const original = globalThis.fetch;
		let calls = 0;
		globalThis.fetch = async () => {
			calls++;
			return Response.json(calls === 1 ? { data: [
				{ id: 'small', context_window: 4096 },
				{ id: 'large', context_length: 2_000_000 },
				{ id: 'matching', context_window: 64_000, context_length: 64_000 },
				{ id: 'gpt-5', max_tokens: 128_000, max_output_tokens: 16_000, max_input_tokens: 120_000 },
				{ id: 'conflicting', context_length: 32_000, context_window: 64_000 },
				{ id: 'duplicate', display_name: 'First', context_window: 32_000 },
				{ id: 'incomplete' },
				...['4096', 4095, 8000.5, 2_000_001, true, null].map((context_length, i) => ({ id: 'invalid-' + i, context_length })),
			], has_more: true, last_id: 'next' } : { data: [
				{ id: 'matching', context_length: 64_000 },
				{ id: 'duplicate', display_name: 'Second', context_length: 16_000 },
				{ id: 'duplicate', context_length: 32_000 },
				{ id: 'incomplete', context_length: 32_000 },
			] });
		};
		try {
			const models = await discoverModels({ apiType: 'anthropic', endpoint: 'https://fixture.invalid', apiKey: 'fixture' });
			assert.equal(calls, 2);
			assert.deepEqual(models, [
				{ id: 'small', contextWindowTokens: 4096 }, { id: 'large', contextWindowTokens: 2_000_000 },
				{ id: 'matching', contextWindowTokens: 64_000 }, { id: 'gpt-5' }, { id: 'conflicting' },
				{ id: 'duplicate', name: 'First' }, { id: 'incomplete' },
				...Array.from({ length: 6 }, (_, i) => ({ id: 'invalid-' + i })),
			]);
		} finally { globalThis.fetch = original; }
	});

	test('missing keys fail before transport, including unapproved local and explicitly requested remote keyless access', async () => {
		const original = globalThis.fetch;
		let requests = 0;
		globalThis.fetch = async () => { requests++; return Response.json({ data: [] }); };
		try {
			for (const apiType of ['openai', 'anthropic']) {
				await assert.rejects(discoverModels({ apiType, endpoint: 'http://127.0.0.1:11434/v1', apiKey: ' ' }), /API 密钥/);
				await assert.rejects(discoverModels({ apiType, endpoint: 'https://fixture.invalid', apiKey: '' }), /API 密钥/);
				for (const endpoint of ['', 'https://fixture.invalid', 'http://localhost.invalid', 'http://127.0.0.1.invalid', 'http://0.0.0.0', 'http://192.168.1.2']) {
					await assert.rejects(discoverModels({ apiType, endpoint, allowKeyless: true }), /API 密钥/);
				}
			}
			assert.equal(requests, 0);
		} finally { globalThis.fetch = original; }
	});

	test('explicit local discovery and chat omit both authentication headers on real loopback HTTP in both protocols', async () => {
		const paths: string[] = [];
		await fixture((req, res) => {
			paths.push(req.url!);
			assert.equal(req.headers.authorization, undefined);
			assert.equal(req.headers['x-api-key'], undefined);
			assert.equal(req.headers.cookie, undefined);
			req.resume();
			if (req.method === 'GET') { res.end('{"data":[{"id":"fixture"}]}'); return; }
			if (req.url?.endsWith('/messages')) {
				res.end('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\ndata: {"type":"message_stop"}\n\n');
			} else {
				res.end('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n');
			}
		}, async origin => {
			const endpoint = origin + '/v1';
			for (const apiType of ['openai', 'anthropic'] as const) {
				await discoverModels({ apiType, endpoint, allowKeyless: true, apiKey: 'stale-key-must-not-be-sent' });
				await probeModelCapability({ apiType, endpoint, credential: { provider: apiType, endpoint }, modelId: 'fixture', capability: 'chat', signal: new AbortController().signal });
			}
			assert.deepEqual(paths, ['/v1/models', '/v1/chat/completions', '/v1/models?limit=1000', '/v1/messages']);
		});
	});

	test('a listed draft model may reject inference, and both protocols preserve the selected route, query and identity', async () => {
		const key = 'synthetic-list-key';
		const requests: { path: string; model?: string; openai: boolean; anthropic: boolean; query: string | null }[] = [];
		await fixture(async (req, res) => {
			const url = new URL(req.url!, 'http://fixture');
			let text = '';
			for await (const part of req) { text += part; }
			const model = text ? JSON.parse(text).model : undefined;
			requests.push({
				path: url.pathname, model, query: url.searchParams.get('tenant'),
				openai: req.headers.authorization === 'Bearer ' + key, anthropic: req.headers['x-api-key'] === key,
			});
			if (req.method === 'GET') { res.end('{"data":[{"id":"restricted"},{"id":"permitted"}]}'); return; }
			if (model !== 'permitted') { res.writeHead(403).end('provider echoed ' + key); return; }
			const anthropic = url.pathname.endsWith('/messages');
			res.setHeader('Content-Type', 'text/event-stream');
			res.write('data: ' + (anthropic ? '{"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}'
				: '{"choices":[{"delta":{"content":"OK"}}]}') + '\n\n');
			res.end('data: ' + (anthropic ? '{"type":"message_stop"}' : '[DONE]') + '\n\n');
		}, async origin => {
			const endpoint = origin + '/custom/v1/?tenant=alpha%2Fbeta';
			for (const apiType of ['openai', 'anthropic']) {
				const models = await discoverModels({ endpoint, apiType, apiKey: key });
				assert.deepEqual(models, [{ id: 'restricted' }, { id: 'permitted' }]);
				const probe = (modelId: string) => probeModelCapability({
					endpoint, apiType, credential: key, modelId, capability: 'chat', signal: new AbortController().signal,
				});
				await assert.rejects(probe(models[0].id), error => error instanceof ModelProbeError && error.kind === 'authentication'
					&& error.status === 403 && !error.message.includes(key));
				await probe(models[1].id);
				const post = apiType === 'openai' ? '/custom/v1/chat/completions' : '/custom/v1/messages';
				assert.deepEqual(requests.splice(0), [undefined, 'restricted', 'permitted'].map(model => ({
					path: model ? post : '/custom/v1/models', model, query: 'alpha/beta', openai: apiType === 'openai', anthropic: apiType === 'anthropic',
				})));
			}
		});
	});

	test('real OpenAI GET uses the entered base/key, preserves query, deduplicates, and allows keyless local services', async () => {
		const requests: { path: string; auth?: string; method?: string }[] = [];
		await fixture((req, res) => {
			requests.push({ path: req.url!, auth: req.headers.authorization, method: req.method });
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ data: [{ id: ' first ' }, { id: 'first', name: 'Duplicate' }, { id: 'second', display_name: 'Second Model' }, { bad: 'row' }] }));
		}, async origin => {
			assert.deepEqual(await discoverModels({ endpoint: origin + '/custom/v1/?version=2', apiType: 'openai', apiKey: ' fixture-key ' }), [{ id: 'first' }, { id: 'second', name: 'Second Model' }]);
			await discoverModels({ endpoint: origin + '/custom/v1/models/', apiType: 'openai', allowKeyless: true });
			assert.deepEqual(requests, [
				{ path: '/custom/v1/models?version=2', auth: 'Bearer fixture-key', method: 'GET' },
				{ path: '/custom/v1/models', auth: undefined, method: 'GET' },
			]);
		});
	});

	test('Anthropic preserves namespace/v1, uses versioned auth, and follows only encoded same-origin cursors', async () => {
		const paths: string[] = [];
		await fixture((req, res) => {
			assert.equal(req.headers['x-api-key'], 'fixture-anthropic');
			assert.equal(req.headers['anthropic-version'], '2023-06-01');
			assert.equal(req.headers.authorization, undefined);
			const url = new URL(req.url!, 'http://fixture');
			assert.equal(url.pathname, '/anthropic/v1/models');
			assert.equal(url.searchParams.get('limit'), '1000');
			paths.push(req.url!);
			res.end(JSON.stringify(url.searchParams.has('after_id')
				? { data: [{ id: 'first' }, { id: 'second', display_name: 'Second' }], has_more: false }
				: { data: [{ id: 'first' }], has_more: true, last_id: 'cursor/?&=' }));
		}, async origin => {
			assert.deepEqual(await discoverModels({ endpoint: origin + '/anthropic/v1/', apiType: 'anthropic', apiKey: 'fixture-anthropic' }), [{ id: 'first' }, { id: 'second', name: 'Second' }]);
			assert.equal(paths.length, 2);
			assert.equal(new URL(paths[1], origin).searchParams.get('after_id'), 'cursor/?&=');
		});
	});

	test('empty endpoint agrees with credential defaults and Anthropic root appends v1 once', async () => {
		const originalFetch = globalThis.fetch;
		const urls: string[] = [];
		globalThis.fetch = (async input => { urls.push(String(input)); return new Response('{"data":[]}'); }) as typeof fetch;
		try {
			await discoverModels({ endpoint: ' ', apiType: 'openai', apiKey: 'fixture-key' });
			await discoverModels({ endpoint: '', apiType: 'anthropic', apiKey: 'fixture-key' });
			await discoverModels({ endpoint: 'https://fixture.invalid/anthropic', apiType: 'anthropic', apiKey: 'fixture-key' });
			assert.deepEqual(urls, ['https://api.openai.com/v1/models', 'https://api.anthropic.com/v1/models?limit=1000', 'https://fixture.invalid/anthropic/v1/models?limit=1000']);
		} finally { globalThis.fetch = originalFetch; }
	});

	test('invalid destinations and pre-cancelled requests never call the transport', async () => {
		const originalFetch = globalThis.fetch;
		let calls = 0;
		globalThis.fetch = async () => { calls++; throw new Error('unexpected request'); };
		try {
			for (const endpoint of ['not a URL', 'file:///tmp/key', 'https://name:secret@fixture.invalid', 'https://fixture.invalid/#secret']) {
				await assert.rejects(discoverModels({ endpoint, apiType: 'openai', apiKey: 'secret' }), /HTTP\(S\)/);
			}
			await assert.rejects(discoverModels({ endpoint: 'https://fixture.invalid', apiType: 'unsupported' }), /HTTP\(S\)/);
			const ctl = new AbortController(); ctl.abort();
			await assert.rejects(discoverModels({ endpoint: 'https://fixture.invalid', apiType: 'openai', signal: ctl.signal }), { name: 'AbortError' });
			assert.equal(calls, 0);
		} finally { globalThis.fetch = originalFetch; }
	});

	test('empty, malformed, unauthorized and unsupported responses never invent models or expose response secrets', async () => {
		await fixture((req, res) => {
			const route = req.url!.split('/')[1];
			if (route === 'empty') { res.end('{"data":[]}'); return; }
			if (route === 'malformed') { res.end('<html>provider failure</html>'); return; }
			if (route === 'wrong') { res.end('{"models":["not-the-api-schema"]}'); return; }
			if (route === 'invalid') { res.end('{"data":[{"id":42},{"id":""}]}'); return; }
			res.statusCode = Number(route);
			res.end('provider echoed fixture-secret-token');
		}, async origin => {
			assert.deepEqual(await discoverModels({ endpoint: origin + '/empty', apiType: 'openai', apiKey: 'fixture-key' }), []);
			for (const route of ['malformed', 'wrong', 'invalid']) { await assert.rejects(discoverModels({ endpoint: origin + '/' + route, apiType: 'openai', apiKey: 'fixture-key' }), /格式无效/); }
			for (const [status, kind] of [[401, 'authentication'], [403, 'authentication'], [404, 'unsupported'], [405, 'unsupported'],
				[408, 'timeout'], [429, 'rateLimit'], [500, 'unavailable']] as const) {
				await assert.rejects(discoverModels({ endpoint: origin + '/' + status, apiType: 'openai', apiKey: 'fixture-secret-token' }),
					error => error instanceof ModelDiscoveryError && error.kind === kind && error.status === status
						&& error.message.includes(String(status)) && !error.message.includes('fixture-secret-token'));
			}
		});
	});

	test('both authentication schemes reject redirects before opening another origin', async () => {
		let destinationRequests = 0;
		const destination = createServer((req, res) => { destinationRequests++; req.resume(); res.end('{"data":[]}'); });
		const destinationUrl = await listen(destination);
		try {
			await fixture((req, res) => { req.resume(); res.writeHead(307, { location: destinationUrl + '/leak' }); res.end(); }, async origin => {
				for (const apiType of ['openai', 'anthropic']) {
					await assert.rejects(discoverModels({ endpoint: origin, apiType, apiKey: 'must-not-leak' }), /重定向/);
					await assert.rejects(probeModelCapability({
						apiType, endpoint: origin, credential: 'must-not-leak', modelId: 'draft', capability: 'chat', signal: new AbortController().signal,
					}), error => error instanceof ModelProbeError && error.kind === 'network' && error.message.includes('重定向'));
				}
				assert.equal(destinationRequests, 0);
			});
		} finally { await close(destination); }
	});

	test('a partially streamed reply can be cancelled or timed out in either protocol without retrying', async () => {
		let received: () => void;
		let requests = 0;
		await fixture((req, res) => {
			requests++;
			req.resume();
			res.writeHead(200, { 'Content-Type': 'text/event-stream' });
			res.write(req.url?.endsWith('/messages') ? 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}\n\n'
				: 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
			received();
		}, async origin => {
			for (const apiType of ['openai', 'anthropic']) {
				const controller = new AbortController();
				const probe = (signal: AbortSignal, timeoutMs?: number) => probeModelCapability({
					endpoint: origin, apiType, credential: 'synthetic', modelId: 'draft', capability: 'chat', signal, timeoutMs,
				});
				const started = new Promise<void>(resolve => received = resolve);
				const cancelled = assert.rejects(probe(controller.signal), error => error instanceof Error && error.name === 'AbortError' && !error.message.includes('synthetic'));
				await started;
				controller.abort(new Error('synthetic'));
				await cancelled;
				await assert.rejects(probe(new AbortController().signal, 100), error => error instanceof ModelProbeError && error.kind === 'timeout');
			}
			assert.equal(requests, 4);
		});
	});

	test('cancellation does not wait for an uncooperative model-list transport or response reader', async () => {
		const original = globalThis.fetch;
		const list = (signal?: AbortSignal) => discoverModels({ apiType: 'openai', endpoint: 'https://fixture.invalid', apiKey: 'fixture', timeoutMs: 20, signal });
		try {
			globalThis.fetch = () => new Promise(() => { });
			await assert.rejects(list(), error => error instanceof ModelDiscoveryError && error.kind === 'timeout');
			let started: () => void;
			const reading = new Promise<void>(resolve => started = resolve);
			globalThis.fetch = async () => new Response(new ReadableStream({ pull() { started(); }, cancel() { return new Promise(() => { }); } }));
			const controller = new AbortController();
			const pending = list(controller.signal);
			await reading;
			controller.abort(new Error('synthetic'));
			await assert.rejects(pending, { name: 'AbortError' });
		} finally { globalThis.fetch = original; }
	});

	test('timeout and external cancellation abort real pending network requests', async () => {
		await fixture((req, res) => {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.write('{"data":[');
			const timer = setTimeout(() => res.end(']}'), 3000);
			res.on('close', () => clearTimeout(timer));
		}, async origin => {
			await assert.rejects(discoverModels({ endpoint: origin, apiType: 'openai', apiKey: 'fixture-key', timeoutMs: 35 }), /超时/);
			const ctl = new AbortController();
			const promise = discoverModels({ endpoint: origin, apiType: 'openai', apiKey: 'fixture-key', signal: ctl.signal });
			const timer = setTimeout(() => ctl.abort(), 35);
			try { await assert.rejects(promise, { name: 'AbortError' }); }
			finally { clearTimeout(timer); }
		});
	});

	test('bounds declared and streamed response sizes, total pages, and model counts', async () => {
		await fixture((req, res) => {
			const url = new URL(req.url!, 'http://fixture');
			if (url.pathname.startsWith('/declared')) { res.setHeader('Content-Length', String(3 * 1024 * 1024)); res.end(); return; }
			if (url.pathname.startsWith('/streamed')) { res.write('{"data":[],"padding":"'); res.end('x'.repeat(2 * 1024 * 1024) + '"}'); return; }
			if (url.pathname.startsWith('/models-count')) { res.end(JSON.stringify({ data: Array.from({ length: 10_001 }, (_, i) => ({ id: 'model-' + i })) })); return; }
			const page = Number(url.searchParams.get('after_id') ?? 0);
			res.end(JSON.stringify({ data: [{ id: 'model-' + page }], has_more: true, last_id: String(page + 1) }));
		}, async origin => {
			for (const route of ['declared', 'streamed', 'models-count']) { await assert.rejects(discoverModels({ endpoint: origin + '/' + route, apiType: 'openai', apiKey: 'fixture-key' }), /过大/); }
			await assert.rejects(discoverModels({ endpoint: origin + '/pages', apiType: 'anthropic', apiKey: 'fixture-key' }), /过大/);
		});
	});

	test('rejects broken pagination instead of returning a misleading partial list', async () => {
		await fixture((req, res) => {
			const mode = req.url!.split('/')[1];
			res.end(JSON.stringify({ data: mode === 'empty' ? [] : [{ id: 'first' }], has_more: true, ...(mode === 'missing' ? {} : { last_id: 'same' }) }));
		}, async origin => {
			for (const mode of ['empty', 'missing', 'repeated']) { await assert.rejects(discoverModels({ endpoint: origin + '/' + mode, apiType: 'anthropic', apiKey: 'fixture-key' }), /格式无效/); }
		});
	});
});
