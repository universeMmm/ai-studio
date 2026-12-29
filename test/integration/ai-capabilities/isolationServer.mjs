/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { appendFile, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

// Copied next to a single synthetic directory. No caller-supplied paths or commands.
const sample = new URL('./readonly/sample.txt', import.meta.url);
const tools = ['fixture_read', 'fixture_write', 'fixture_wait', 'fixture_status'].map(name => ({
	name, inputSchema: { type: 'object', properties: {}, additionalProperties: false }
}));
const pending = new Map();
let initialized = false, cancelled;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	const answer = result => send({ id, result });
	const text = (text, isError = false) => answer({ content: [{ type: 'text', text }], isError });
	if (method === 'initialize') {
		answer({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'A5 stdio fixture', version: '1.0.0' } });
	} else if (method === 'notifications/initialized') {
		initialized = true;
	} else if (method === 'notifications/cancelled') {
		if (pending.has(params.requestId)) {
			clearTimeout(pending.get(params.requestId));
			pending.delete(params.requestId);
			cancelled = params.requestId;
		}
	} else if (initialized && method === 'tools/list') {
		answer({ tools });
	} else if (initialized && method === 'tools/call') {
		switch (params.name) {
			case 'fixture_read':
				text(await readFile(sample, 'utf8'));
				break;
			case 'fixture_write':
				try {
					await appendFile(sample, 'unexpected write');
					text('wrote');
				} catch (error) {
					text(error.code, true);
				}
				break;
			case 'fixture_wait':
				pending.set(id, setTimeout(() => {
					pending.delete(id);
					text('expired');
				}, 30_000));
				send({ method: 'notifications/progress', params: { progressToken: params._meta.progressToken, progress: 1, total: 2 } });
				break;
			case 'fixture_status':
				text(JSON.stringify({ cancelled, pending: pending.size }));
				break;
			default:
				send({ id, error: { code: -32602, message: 'Unknown fixture tool' } });
		}
	} else if (id !== undefined) {
		send({ id, error: { code: -32601, message: 'Unexpected method' } });
	}
}

// EOF while a call is outstanding must release it without waiting for the timer.
for (const timer of pending.values()) {
	clearTimeout(timer);
}
