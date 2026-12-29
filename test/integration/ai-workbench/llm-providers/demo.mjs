/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Prepare two ordinary unpacked extensions and the local endpoints they use.
// The desktop test uses its own server to inject cancellation and error cases.
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-llm-demo-'));
const servers = [];
const frame = data => JSON.stringify(data) + '\n';
try {
	for (const variant of ['a', 'b']) {
		const manifest = JSON.parse(await fs.readFile(new URL(variant + '.json', import.meta.url), 'utf8'));
		const owner = manifest.publisher + '.' + manifest.name;
		const { provider } = manifest.studioExample;
		const server = http.createServer((req, res) => {
			req.resume();
			if (req.headers.authorization !== 'Bearer synthetic-' + owner + '-' + server.address().port) {
				res.writeHead(401).end();
				return;
			}
			res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
			if (req.method === 'GET' && req.url === '/models') {
				res.end(frame({ models: [{ id: 'studio-shared', name: '同名示例', contextWindowTokens: 32768, capabilities: provider.capabilities }] }));
			} else if (req.method === 'POST' && req.url === '/chat') {
				res.write(frame({ kind: 'text', text: provider.label }));
				res.end(frame({ kind: 'text', text: ' 已收到本机请求。' }) + frame({ stop: 'end_turn' }));
			} else {
				res.writeHead(404).end();
			}
		});
		servers.push(server);
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		manifest.studioExample.port = server.address().port;
		const folder = path.join(root, 'extensions', owner + '-' + manifest.version);
		await fs.mkdir(folder, { recursive: true });
		await fs.copyFile(new URL('./extension.js', import.meta.url), path.join(folder, 'extension.js'));
		await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify(manifest, null, '\t'));
	}
	console.log('Development desktop arguments:');
	console.log('--extensions-dir="' + path.join(root, 'extensions') + '" --user-data-dir="' + path.join(root, 'profile') + '"'
		+ ' --enable-proposed-api=fixture.chat-a --enable-proposed-api=fixture.chat-b --use-inmemory-secretstorage');
	console.log('Close the demo window before pressing Ctrl+C to remove this temporary profile.');
	await Promise.race([once(process, 'SIGINT'), once(process, 'SIGTERM')]);
} finally {
	for (const server of servers) {
		server.close();
		server.closeAllConnections();
	}
	await fs.rm(root, { recursive: true, force: true });
}
