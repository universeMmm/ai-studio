/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import http from 'node:http';
import { readFile } from 'node:fs/promises';

const { catalogPort } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
const catalog = new Map([['studio', 'Studio · 本机目录条目']]);
http.createServer((req, res) => {
	const url = new URL(req.url, 'http://127.0.0.1');
	if (req.method !== 'GET' || url.pathname !== '/catalog') { res.writeHead(404).end(); return; }
	res.setHeader('Content-Type', 'text/plain; charset=utf-8');
	res.end(catalog.get(url.searchParams.get('q')) ?? '未找到');
}).listen(catalogPort, '127.0.0.1', () => console.log('Local catalog at http://127.0.0.1:' + catalogPort));
