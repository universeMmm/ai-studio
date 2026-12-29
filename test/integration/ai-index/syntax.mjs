/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from './desktop.mjs';
import { percentile } from './stress/vectors.mjs';
import { corpus, dimensions, probes, reference, vector } from './syntaxCorpus.mjs';

const out = '.build/ai-index-syntax';
const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'studio-syntax-')));
const workspace = path.join(tmp, 'project');
const modelId = 'syntax-fixture';
const report = {
	platform: process.platform, arch: process.arch, pass: false, checks: {}, builds: {}, searches: {}, jumps: [],
	scope: 'Development Electron, actual workspace index, Tree-sitter and main Agent. Synthetic loopback chat and ' + dimensions
		+ '-dimensional phrase vectors. These controlled probes measure retrieval and location. Model quality is outside their scope.',
	metrics: 'All hits require the expected file. Phrase measures a body match, start the declaration line, trimmed the AST lines after newline normalization and outer whitespace removal, and exact both line boundaries plus the phrase.',
	timing: 'One cold index build per fresh profile, legacy first. Renderer time from enabling until the ready event includes persistence, WASM loading and loopback requests. The OS file cache and loopback process are shared.',
};
const digest = text => createHash('sha256').update(text).digest('hex');
const normalize = text => text.replace(/\r\n/g, '\n').replace(/\r$/, '');
const files = {};
const requests = { documents: [], batches: 0, queries: 0, chats: 0 };
let app, page, driver, origin, target, stage = 'setup';
const phase = value => { stage = value; console.log('Syntax / ' + stage); };

const server = http.createServer(async (req, res) => {
	res.setHeader('Access-Control-Allow-Origin', '*');
	res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
	try {
		assert.equal(req.headers.host, new URL(origin).host);
		assert.ok(!req.headers.authorization && !req.headers['x-api-key'] && !req.headers.cookie);
		assert.equal(req.method, 'POST');
		const body = [];
		for await (const chunk of req) { body.push(chunk); }
		const { input, messages } = JSON.parse(Buffer.concat(body).toString());
		if (req.url === '/v1/embeddings') {
			assert.ok(Array.isArray(input) && input.length > 0 && input.length <= 16);
			const query = input.length === 1 && probes.find(p => p.query === input[0]);
			if (query) { requests.queries++; }
			else {
				requests.batches++;
				assert.ok(input.every(text => text.length <= 8000));
				requests.documents.push(...input.map(digest));
			}
			const data = input.map((text, index) => ({ index, embedding: vector(text, query) }));
			res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
			return;
		}
		assert.equal(req.url, '/v1/chat/completions');
		assert.ok(target && JSON.stringify(messages.findLast(message => message.role === 'user').content).includes(target.query));
		const system = messages.find(message => message.role === 'system').content;
		assert.ok(normalize(system).includes(':' + target.file + ':' + target.startLine + '\n' + normalize(target.content)));
		requests.chats++;
		res.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const choice of [{ delta: { content: '已收到检索结果。' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
			res.write('data: ' + JSON.stringify({ choices: [choice] }) + '\n\n');
		}
		res.end('data: [DONE]\n\n');
	} catch (error) {
		report.rejectedRequest ??= failure(error);
		res.writeHead(400).end();
	}
});

function failure(error) {
	return {
		stage, line: Number(/syntax(?:Corpus)?\.mjs:(\d+):/.exec(error.stack)?.[1]) || undefined,
		type: error.name === 'TimeoutError' ? 'timeout' : error.code === 'ERR_ASSERTION' ? 'assertion' : 'runtime',
	};
}

async function launch(syntax) {
	const profile = path.join(tmp, syntax ? 'syntax' : 'legacy');
	for (const [file, text] of Object.entries(files)) {
		assert.equal(await fs.readFile(path.join(workspace, file), 'utf8'), text);
	}
	const endpoint = origin + '/v1', keylessEndpoint = { provider: 'openai', endpoint };
	const model = { modelId, apiType: 'openai', endpoint, keylessEndpoint, contextWindowTokens: 64000 };
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User/chatLanguageModels.json'), JSON.stringify([
		{ vendor: 'ai-studio', name: 'Fixture', settings: { Fixture: model } },
	]));
	await fs.writeFile(path.join(profile, 'User/settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'git.enabled': false,
		'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'workbench.enableExperiments': false, 'workbench.reduceMotion': 'on',
		'ai.modelId': modelId, 'ai.modelName': 'Fixture', 'ai.apiType': 'openai', 'ai.apiBase': endpoint, 'ai.keylessEndpoint': keylessEndpoint,
		'chat.agent.enabled': true, 'chat.mcp.autostart': 'never', 'ai.index.enabled': false, 'ai.index.syntaxChunks': syntax,
		'ai.index.requestInterval': 0, 'ai.index.batchSize': 16,
	}));
	app = await launchDesktop(workspace, profile, path.join(profile, 'extensions'), [
		'--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(30000);
	await page.route(url => /^https?:$/.test(url.protocol) && url.origin !== origin, route => route.abort());
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 60000 });
	await (await app.browserWindow(page)).evaluate(w => { w.setContentSize(1250, 800); w.show(); w.focus(); });
	await page.bringToFront();
	driver = await page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IAIIndexService }, { IAIModelService }, { IConfigurationService, ConfigurationTarget },
			{ IEditorService }, { IChatWidgetService }] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/aiIndexService', 'platform/ai/browser/aiModelService',
			'platform/configuration/common/configuration', 'workbench/services/editor/common/editorService', 'workbench/contrib/chat/browser/chat',
		].map(name => import(base + name + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
			const index = a.get(IAIIndexService), model = a.get(IAIModelService), config = a.get(IConfigurationService);
			const editors = a.get(IEditorService), chat = a.get(IChatWidgetService);
			const widget = () => chat.getAllWidgets().find(w => w.domNode.closest('.studio-thread'));
			const builder = () => index.indexes.values().next().value?.builder;
			let elapsedMs;
			return {
				ready: () => model.connectionState === 'configured' && !index.stats.enabled,
				async fresh() {
					const dbs = await indexedDB.databases();
					return !dbs.some(db => db.name?.startsWith('ai-studio-index:')) && !index.stats.totalChunks && !index.stats.lastIndexedAt;
				},
				stats: () => index.stats,
				input: () => widget()?.getInput(),
				begin: async key => {
					elapsedMs = undefined;
					const started = performance.now();
					const listener = index.onDidBecomeReady(() => {
						elapsedMs = performance.now() - started;
						listener.dispose();
					});
					if (key) { await config.updateValue('ai.index.' + key, true, ConfigurationTarget.USER_LOCAL); }
					else { await index.reindex(); }
				},
				snapshot() {
					const store = builder().getStore();
					const records = {};
					for (const file of store.filePaths) {
						const { chunkVersion, syntaxFallback } = store.getMetadata(file);
						const chunks = store.getChunks(file).map(({ chunk }) => chunk);
						records[file.split(/[\\/]/).pop()] = { chunkVersion, syntaxFallback, chunks };
					}
					return { elapsedMs, diagnostics: builder().diagnostics(), stats: index.stats, records };
				},
				async lookup(query) {
					const start = performance.now();
					const hits = await index.search(query, 5);
					return { ms: performance.now() - start, hits };
				},
				selection() {
					const control = editors.activeTextEditorControl;
					const range = control?.getSelection?.();
					if (!range) { return undefined; }
					const model = control.getModel();
					return {
						file: model.uri.fsPath.split(/[\\/]/).pop(), text: model.getValueInRange(range),
						start: range.startLineNumber, end: range.endLineNumber, whole: range.startColumn === 1 && range.endColumn === model.getLineMaxColumn(range.endLineNumber),
					};
				},
			};
		});
	});
	await page.waitForFunction(d => d.ready(), driver);
	assert.ok(await driver.evaluate(d => d.fresh()));
}

async function build(name, syntax, key, changed = Object.keys(files)) {
	phase(name);
	const before = await driver.evaluate(d => d.stats().lastIndexedAt);
	const { batches, documents } = requests;
	const offset = documents.length;
	if (key === 'edit') {
		await fs.writeFile(path.join(workspace, 'nested.ts'), files['nested.ts']);
	} else {
		await driver.evaluate((d, key) => d.begin(key), key);
	}
	await page.waitForFunction(([d, stamp]) => {
		const stats = d.stats();
		return stats.state === 'error' || stats.isReady && stats.state === 'idle' && stats.lastIndexedAt > stamp;
	}, [driver, before]);
	const { elapsedMs, diagnostics, stats, records } = await driver.evaluate(d => d.snapshot());
	const row = report.builds[name] = {
		elapsedMs: key === 'edit' ? undefined : elapsedMs,
		chunkMs: key === 'enabled' ? diagnostics.chunkMs : undefined,
		enumerationMs: key === 'enabled' ? diagnostics.enumerationMs : undefined,
		files: stats.totalFiles, chunks: stats.totalChunks, estimatedIndexBytes: stats.memoryBytes,
		documentRequests: requests.batches - batches, embeddedChunks: documents.length - offset, byFile: {},
	};
	assert.equal(stats.state, 'idle');
	if (key !== 'edit') { assert.ok(elapsedMs > 0); }
	if (key === 'enabled') { assert.equal(row.embeddedChunks, stats.totalChunks); }
	assert.ok(!stats.memoryLimited && !stats.limited && !report.rejectedRequest);
	assert.deepEqual(Object.keys(records).sort(), Object.keys(files).sort());
	const expected = [];
	for (const [file, { chunks, syntaxFallback, chunkVersion }] of Object.entries(records)) {
		const lines = files[file].split('\n');
		row.byFile[file] = { chunks: chunks.length, chunkVersion, fallback: !!syntaxFallback };
		if (syntax && !file.endsWith('.py')) { assert.match(chunkVersion, /tree-sitter/); }
		else { assert.equal(chunkVersion, undefined); }
		assert.equal(!!syntaxFallback, syntax && file === 'broken.ts');
		assert.ok(chunks.length > 0 && new Set(chunks.map(c => c.startLine)).size === chunks.length);
		for (const { startLine, endLine, content } of chunks) {
			assert.ok(startLine >= 1 && startLine <= endLine && endLine <= lines.length && content.length <= 8000);
			assert.equal(normalize(content), normalize(lines.slice(startLine - 1, endLine).join('\n')));
			if (changed.includes(file)) { expected.push(digest(content)); }
		}
	}
	// Compare the complete multiset of actual network inputs, including duplicate
	// passages. Neither source text nor its hashes go into the report.
	assert.deepEqual(documents.slice(offset).sort(), expected.sort());
	return records;
}

function verifySyntax(records, ranges) {
	for (const { file, name } of probes) {
		if (!ranges.has(name)) { continue; }
		const [first, last] = ranges.get(name);
		const chunks = records[file].chunks.filter(chunk => chunk.name === name);
		if (name === 'accumulate') {
			assert.ok(chunks.length > 1);
			assert.equal(chunks[0].startLine, first);
			assert.equal(chunks.at(-1).endLine, last);
			for (let i = 1; i < chunks.length; i++) { assert.equal(chunks[i].startLine, chunks[i - 1].endLine + 1); }
		} else {
			assert.ok(chunks.some(chunk => chunk.startLine === first && chunk.endLine === last), name);
		}
	}
}

async function measure(name, ranges) {
	phase(name + ' searches');
	const before = requests.queries, times = [];
	const result = report.searches[name] = { samples: 0, phraseAt1: 0, startAt1: 0, trimmedAt1: 0, exactAt1: 0, exactAt5: 0, misses: [] };
	for (const probe of probes.filter(p => p.real)) {
		const { ms, hits } = await driver.evaluate((d, q) => d.lookup(q), probe.query);
		const [first, last] = ranges.get(probe.name);
		const contains = hit => hit.filePath === probe.file && normalize(hit.content).includes(probe.phrase);
		const rank = hits.findIndex(hit => contains(hit) && hit.startLine === first && hit.endLine === last);
		result.samples++;
		const top = hits[0];
		if (top?.filePath === probe.file) {
			const expected = normalize(files[probe.file].split('\n').slice(first - 1, last).join('\n')).trim();
			if (contains(top)) { result.phraseAt1++; }
			if (top.startLine === first) { result.startAt1++; }
			if (normalize(top.content).trim() === expected) { result.trimmedAt1++; }
		}
		if (rank === 0) { result.exactAt1++; }
		if (rank >= 0) { result.exactAt5++; }
		else { result.misses.push(probe.name); }
		times.push(ms);
	}
	result.p50Ms = percentile(times, .5);
	result.p95Ms = percentile(times, .95);
	assert.equal(requests.queries - before, result.samples);
	assert.ok(result.exactAt1 <= result.startAt1 && result.exactAt1 <= result.trimmedAt1);
	return result;
}

async function locate(records, name) {
	const probe = probes.find(p => p.name === name);
	const chunk = records[probe.file].chunks.find(c => c.name === name && normalize(c.content).includes(probe.phrase));
	assert.ok(chunk);
	const { hits } = await driver.evaluate((d, q) => d.lookup(q), probe.query);
	assert.ok(hits.some(hit => hit.filePath === probe.file && hit.startLine === chunk.startLine && hit.endLine === chunk.endLine
		&& hit.content === chunk.content));
	return { ...probe, ...chunk };
}

async function jump(records, name) {
	phase('open ' + name);
	target = await locate(records, name);
	const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
	const inspector = page.locator('.studio-inspector:visible');
	if (await inspector.isVisible()) { await inspector.locator('.studio-inspector-close').click(); }
	if (report.jumps.length) {
		await page.locator('.studio-new-button:visible').click();
		await page.locator('.studio-welcome:visible').waitFor();
	}
	const { chats, queries } = requests;
	await page.keyboard.press(mod + '+l');
	await page.locator('.studio-thread:visible .interactive-input-part .monaco-editor[role=code]:focus-within').waitFor();
	await page.keyboard.insertText(target.query);
	await page.waitForFunction(([d, prompt]) => d.input() === prompt, [driver, target.query]);
	await page.keyboard.press('Enter');
	await page.locator('.studio-thread:visible').getByText('已收到检索结果。').last().waitFor();
	assert.equal(requests.chats, chats + 1);
	assert.equal(requests.queries, queries + 1);
	await page.locator('.studio-review:visible').click();
	await inspector.locator('.studio-inspector-metric').filter({ hasText: '本轮输入' }).click();
	const { file, startLine, endLine, content } = target;
	const location = '第 ' + (startLine === endLine ? startLine : startLine + '–' + endLine) + ' 行 · 检索';
	const button = inspector.locator('button.studio-source-reveal').filter({ hasText: location }).filter({ hasText: file }).first();
	await inspector.locator('.studio-input-source').first().waitFor();
	if (!await button.isVisible()) {
		report.missingJump = { file, location, links: await inspector.locator('button.studio-source-reveal .studio-source-action').allTextContents() };
	}
	await button.press('Enter');
	await page.waitForFunction(([d, file]) => d.selection()?.file === file, [driver, file]);
	const selected = await driver.evaluate(d => d.selection());
	assert.deepEqual([selected.start, selected.end, selected.whole], [startLine, endLine, true]);
	assert.equal(normalize(selected.text), normalize(content));
	report.jumps.push({ file, name, startLine, endLine });
	target = undefined;
	await page.keyboard.press(mod + '+w');
	await page.locator('.studio-thread:visible').waitFor();
}

try {
	await fs.mkdir(out, { recursive: true });
	await fs.mkdir(workspace);
	Object.assign(files, await corpus());
	const ranges = reference(files);
	await Promise.all(Object.entries(files).map(([name, text]) => fs.writeFile(path.join(workspace, name), text)));
	report.corpus = { bytes: Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0),
		repositoryTargets: probes.filter(p => p.real).length, fixtures: ['nested.ts', 'long.ts', 'broken.ts', 'notes.py'] };
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = 'http://127.0.0.1:' + server.address().port;

	phase('legacy launch');
	await launch(false);
	const legacy = await build('legacy', false, 'enabled');
	const baseline = await measure('legacy', ranges);
	const upgraded = await build('upgrade', true, 'syntaxChunks', Object.keys(files).filter(file => !file.endsWith('.py')));
	verifySyntax(upgraded, ranges);
	for (const file of ['broken.ts', 'notes.py']) { assert.deepEqual(upgraded[file].chunks, legacy[file].chunks); }
	await build('unchanged', true, undefined, []);
	report.checks.selectiveUpgrade = true;
	await app.close();
	app = undefined;

	phase('syntax launch');
	await launch(true);
	const fresh = await build('syntax', true, 'enabled');
	report.checks.freshColdIndexes = true;
	verifySyntax(fresh, ranges);
	assert.deepEqual(fresh, upgraded);
	const current = await measure('syntax', ranges);
	assert.equal(current.exactAt5, current.samples);
	assert.ok(current.exactAt5 > baseline.exactAt5);
	report.checks.locationImproved = true;
	phase('fallback searches');
	for (const { file, phrase, query } of probes.filter(p => !ranges.has(p.name))) {
		const { hits } = await driver.evaluate((d, q) => d.lookup(q), query);
		assert.ok(hits[0].filePath === file && hits[0].content.includes(phrase));
	}
	report.checks.fallbackSearch = true;
	await jump(fresh, 'resolve');
	await jump(fresh, 'accumulate');

	files['nested.ts'] = '// 新增中文行 🌲\r\n' + files['nested.ts'].replace('你好，🌏', '上午好，世界🌎');
	const revised = reference(files);
	assert.equal(revised.get('formatLabel')[0], ranges.get('formatLabel')[0] + 1);
	const edited = await build('watcher', true, 'edit', ['nested.ts']);
	verifySyntax(edited, revised);
	await jump(edited, 'formatLabel');
	report.checks.editedUnicode = true;
	assert.ok(!report.rejectedRequest);
	report.pass = true;
} catch (error) {
	report.failure = failure(error);
	process.exitCode = 1;
} finally {
	await app?.close().catch(() => {});
	server.closeAllConnections();
	server.close();
	await fs.writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report, null, 2));
	await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
