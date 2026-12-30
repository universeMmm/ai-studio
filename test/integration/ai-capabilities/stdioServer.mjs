/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';

// The three fixture definitions differ only in their launch eligibility. No
// tool can supply a path or command. Instrumentation stays in the temporary cwd.
const mode = process.argv[2];
if (!['local', 'plain', 'remote'].includes(mode)) { throw new Error('Unknown fixture'); }
const log = event => appendFile(mode + '.events', event + '\n');
const tools = ['fixture_read', 'fixture_write', 'fixture_wait'].map(name => ({
	name, description: 'Synthetic sandbox check', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
	annotations: { readOnlyHint: name !== 'fixture_write', openWorldHint: false },
}));
await writeFile(mode + '.pid', String(process.pid));
await log('started');
const pending = new Set();
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	const send = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
	const answer = (text, isError = false) => send({ content: [{ type: 'text', text }], isError });
	if (method === 'initialize') {
		send({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'Local fixture', version: '1.0.0' } });
	} else if (method === 'tools/list') {
		send({ tools });
	} else if (method === 'tools/call') {
		if (params.name === 'fixture_read') {
			await log('read');
			answer(await readFile('readonly/sample.txt', 'utf8'));
		} else if (params.name === 'fixture_write') {
			await log('write');
			try {
				await appendFile('readonly/sample.txt', 'unexpected write');
				answer('changed');
			} catch (error) {
				const denied = ['EPERM', 'EACCES', 'EROFS'].includes(error.code);
				await log(denied ? 'denied' : 'other-error');
				answer(denied ? 'WRITE_BLOCKED' : 'UNEXPECTED_ERROR', true);
			}
		} else if (params.name === 'fixture_wait') {
			pending.add(id);
			await log('waiting');
		} else { answer('UNKNOWN_TOOL', true); }
	} else if (method === 'notifications/cancelled' && pending.delete(params.requestId)) {
		await log('cancelled');
	} else if (id !== undefined) { send({}); }
}
await log('eof');
