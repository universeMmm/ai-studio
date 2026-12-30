/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from './desktop.mjs';

const out = '.build/ai-index-routes';
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-index-routes-'));
const profile = path.join(tmp, 'profile'), workspace = path.join(tmp, 'workspace');
const report = {
	platform: process.platform, arch: process.arch, pass: false, checks: {}, requests: [], screenshots: [], cache: {},
	scope: 'Electron, real AIModelService and IndexedDB, keyless loopback OpenAI-compatible embeddings. All inputs and vectors are synthetic.',
};
const dimensions = new Map([['ts', 2], ['py', 3], ['py-next', 3], ['py-final', 3]]);
const semantic = 'MEANING_ONLY', keyword = 'PYTHON_MARKER';
const documents = [
	{ name: 'match.ts', body: 'export const typescriptMatch = true;', language: 'ts', match: true },
	{ name: 'other.ts', body: 'export const typescriptOther = true;', language: 'ts', match: false },
	{ name: 'match.py', body: 'PYTHON_MARKER = True', language: 'py', match: true },
	{ name: 'other.py', body: 'python_other = True', language: 'py', match: false },
];
let endpoint, app, page, driver, stage = 'setup', offline = false;
const phase = value => { stage = value; console.log('Index routes / ' + stage); };
const routes = model => ({
	typescript: { provider: 'openai', endpoint, model: 'ts', dimensions: 2 },
	python: { provider: 'openai', endpoint, model, dimensions: 3 },
});

const service = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, http-referer, x-title');
	if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
	try {
		assert.ok(req.method === 'POST' && req.url === '/v1/embeddings');
		assert.ok(!req.headers.authorization && !req.headers.cookie && !req.headers['x-api-key']);
		let body = '';
		for await (const chunk of req) { body += chunk; }
		const message = JSON.parse(body);
		assert.deepEqual(Object.keys(message).sort(), ['dimensions', 'input', 'model']);
		const { model, input } = message;
		assert.ok(dimensions.has(model) && message.dimensions === dimensions.get(model));
		assert.ok(Array.isArray(input) && input.length);
		const query = input.length === 1 && (input[0] === semantic || input[0] === keyword);
		const language = model === 'ts' ? 'ts' : 'py';
		const data = input.map((text, index) => {
			const document = documents.find(item => item.body === text);
			assert.ok(query || document?.language === language);
			const match = query || document.match;
			const embedding = language === 'ts' ? (match ? [1, 0] : [0, 1]) : (match ? [0, 0, 1] : [1, 0, 0]);
			return { index, embedding };
		});
		if (!query) { assert.equal(new Set(input).size, input.length); }
		const status = offline && language === 'py' ? 503 : 200;
		// Report only allowlisted model IDs and aggregate request properties.
		report.requests.push({ stage, model, dimensions: dimensions.get(model), kind: query ? 'query' : 'documents', count: input.length, status });
		res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(status === 200 ? { data: data.reverse() } : {}));
	} catch {
		report.invalidRequest = true;
		res.writeHead(400).end();
	}
});

async function launch() {
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(30000);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== serviceOrigin(), route => route.abort());
	await page.locator('.studio-session-navigation').waitFor({ timeout: 60000 });
	await (await app.browserWindow(page)).evaluate(w => { w.setContentSize(1250, 800); w.show(); w.focus(); });
	await page.bringToFront();
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IAIIndexService }, { IAIModelService }, { IConfigurationService, ConfigurationTarget },
			{ IWorkspaceContextService }, { indexEmbeddingKey, readIndexEmbeddingRoutes }] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/aiIndexService', 'platform/ai/browser/aiModelService',
			'platform/configuration/common/configuration', 'platform/workspace/common/workspace', 'platform/ai/common/indexEmbedding',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const index = a.get(IAIIndexService), model = a.get(IAIModelService), config = a.get(IConfigurationService);
			const root = a.get(IWorkspaceContextService).getWorkspace().folders[0].uri.fsPath;
			return {
				configured: () => model.connectionState === 'configured' && model.currentProviderId === 'openai',
				stats: () => {
					const { state, totalFiles, totalChunks, isReady, lastIndexedAt, unavailableLanguages } = index.stats;
					return { state, totalFiles, totalChunks, isReady, lastIndexedAt, unavailable: unavailableLanguages ?? [] };
				},
				set: (key, value) => config.updateValue(key, value, ConfigurationTarget.USER_LOCAL),
				search: async query => (await index.search(query, 4)).map(hit => hit.filePath),
				async cache() {
					const name = 'ai-studio-index:' + root;
					if (!(await indexedDB.databases()).some(db => db.name === name)) { return undefined; }
					const read = request => new Promise((resolve, reject) => {
						request.onsuccess = () => resolve(request.result);
						request.onerror = () => reject(request.error);
					});
					const db = await read(indexedDB.open(name));
					try {
						const rows = await read(db.transaction('files', 'readonly').objectStore('files').getAll());
						const routes = readIndexEmbeddingRoutes(config);
						// Never return a workspace path, source, raw key or stored vector.
						const result = { files: rows.length, typescript: 0, python: 0, current: 0, valid: true };
						for (const { entries, metadata } of rows) {
							const { language, dimensions, embeddingKey } = metadata;
							if (language !== 'typescript' && language !== 'python') { result.valid = false; continue; }
							result[language]++;
							if (embeddingKey === indexEmbeddingKey(routes.get(language))) { result.current++; }
							result.valid &&= dimensions === (language === 'typescript' ? 2 : 3) && entries.length === 1
								&& entries[0].embedding.length === dimensions && !embeddingKey.includes('127.0.0.1');
						}
						return result;
					} finally { db.close(); }
				},
			};
		});
	});
	await page.waitForFunction(d => d.configured(), driver);
}

const serviceOrigin = () => 'http://127.0.0.1:' + service.address().port;
const stats = () => driver.evaluate(d => d.stats());
const search = query => driver.evaluate((d, query) => d.search(query), query);
const set = (key, value) => driver.evaluate((d, args) => d.set(...args), [key, value]);
function requests(kind, expected) {
	const seen = report.requests.filter(item => item.stage === stage && item.kind === kind);
	assert.deepEqual(seen.map(item => [item.model, item.count, item.status]).sort(), expected.sort());
	assert.ok(!report.invalidRequest);
}
async function ready(previous = 0, unavailable = []) {
	await page.waitForFunction(([d, before]) => {
		const status = d.stats();
		return status.state === 'error' || status.isReady && status.state === 'idle' && status.lastIndexedAt > before;
	}, [driver, previous]);
	const status = await stats();
	assert.equal(status.state, 'idle');
	assert.equal(status.totalFiles, 4);
	assert.equal(status.totalChunks, 4);
	assert.deepEqual(status.unavailable, unavailable);
	const cache = report.cache[stage] = await driver.evaluate(d => d.cache());
	assert.deepEqual(cache, { files: 4, typescript: 2, python: 2, current: unavailable.length ? 2 : 4, valid: true });
}
async function ranked(model) {
	const hits = await search(semantic);
	assert.deepEqual(hits.slice(0, 2).sort(), ['match.py', 'match.ts']);
	assert.deepEqual(hits.slice(2).sort(), ['other.py', 'other.ts']);
	requests('query', [['ts', 1, 200], [model, 1, 200]]);
}

try {
	await fs.mkdir(out, { recursive: true });
	service.listen(0, '127.0.0.1');
	await once(service, 'listening');
	endpoint = serviceOrigin() + '/v1';
	await fs.mkdir(workspace);
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await Promise.all(documents.map(item => fs.writeFile(path.join(workspace, item.name), item.body)));
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'workbench.enableExperiments': false, 'workbench.reduceMotion': 'on',
		'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.modelId': 'fixture', 'ai.modelName': 'Fixture',
		'ai.keylessEndpoint': { provider: 'openai', endpoint },
		'ai.index.enabled': false, 'ai.index.requestInterval': 0, 'ai.index.batchSize': 16, 'ai.index.embeddingRoutes': routes('py'),
	}));
	phase('initial');
	await launch();
	await set('ai.index.enabled', true);
	await ready();
	requests('documents', [['ts', 2, 200], ['py', 2, 200]]);
	await ranked('py');
	report.checks.twoSpaces = true;

	phase('switch');
	const initial = await stats();
	await set('ai.index.embeddingRoutes', routes('py-next'));
	await ready(initial.lastIndexedAt);
	requests('documents', [['py-next', 2, 200]]);
	await ranked('py-next');
	report.checks.onlyPythonRebuilt = true;

	phase('queryOutage');
	offline = true;
	assert.deepEqual(await search(semantic), ['match.ts', 'other.ts']);
	requests('query', [['ts', 1, 200], ['py-next', 1, 503]]);
	assert.deepEqual((await stats()).unavailable, ['python']);
	report.checks.liveQueryFailureIsolated = true;

	phase('buildOutage');
	const before = await stats();
	await set('ai.index.embeddingRoutes', routes('py-final'));
	await ready(before.lastIndexedAt, ['python']);
	requests('documents', [['py-final', 2, 503]]);
	assert.deepEqual(await search(semantic), ['match.ts', 'other.ts']);
	const hits = await search(keyword);
	assert.ok(hits.includes('match.py') && hits.includes('match.ts') && !hits.includes('other.py'));
	requests('query', [['ts', 1, 200], ['ts', 1, 200]]);
	report.checks.keywordAndHealthyRoute = true;

	phase('inspector');
	const inspector = page.locator('.studio-inspector:visible');
	if (!await inspector.isVisible()) { await page.locator('button.studio-review:visible').click(); }
	await inspector.locator('button[data-focus="metric:context"]:visible, button[data-focus="context"]:visible').first().click();
	const warning = inspector.locator('.studio-inspector-summary').filter({ hasText: 'Python 的向量检索暂不可用' });
	await warning.waitFor();
	assert.match(await warning.innerText(), /关键词搜索.*更新索引/);
	const capture = async name => {
		const text = await inspector.innerText();
		assert.ok(!text.includes(tmp) && !text.includes('127.0.0.1') && !documents.some(doc => text.includes(doc.body)));
		await page.mouse.move(0, 0);
		await inspector.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled', scale: 'css' });
		report.screenshots.push(name + '.png');
	};
	await warning.evaluate(node => node.scrollIntoView({ block: 'nearest', behavior: 'instant' }));
	await warning.waitFor({ state: 'visible' });
	await capture('offline');
	report.checks.indicator = true;

	phase('recovery');
	offline = false;
	const previous = await stats();
	await inspector.locator('button[data-focus="reindex"]').press('Enter');
	await ready(previous.lastIndexedAt);
	await warning.waitFor({ state: 'hidden' });
	await capture('restored');
	requests('documents', [['py-final', 2, 200]]);
	await ranked('py-final');
	report.checks.keyboardRecovery = true;

	phase('restart');
	await app.close();
	await launch();
	await ready();
	await ranked('py-final');
	requests('documents', []);
	assert.equal(report.requests.filter(item => item.kind === 'documents').length, 5);
	report.checks.persistedWithoutReembedding = report.pass = true;
} catch (error) {
	report.failure = {
		stage, line: Number(/routes\.mjs:(\d+):/.exec(error.stack)?.[1]) || undefined,
		type: error.name === 'TimeoutError' ? 'timeout' : error.code === 'ERR_ASSERTION' ? 'assertion' : 'runtime',
	};
	report.last = await driver?.evaluate(d => d.stats()).catch(() => undefined);
	process.exitCode = 1;
} finally {
	await app?.close().catch(() => {});
	service.closeAllConnections();
	service.close();
	await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report, null, 2));
	await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
