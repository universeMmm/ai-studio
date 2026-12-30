/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright';
import { reviewAppearance } from './reviewAppearance.mjs';

const { build } = createRequire(new URL('../../../build/package.json', import.meta.url))('esbuild');
const output = path.resolve('.build/ai-review-layout');

// Bundle the production renderers and their styles directly. No workbench,
// persistent user profile, model, checkout or native file system access.
async function loadComponents(page) {
	const { outputFiles } = await build({
		stdin: {
			contents: `
				import './base/browser/ui/codicons/codicon/codicon.css';
				import './workbench/contrib/studioShell/browser/media/studioShell.css';
				export { getCodiconFontCharacters } from './base/common/codiconsUtil.js';
				export { URI } from './base/common/uri.js';
				export { openRuleReview } from '../../test/integration/ai-workbench/reviewRuleInteraction.mjs';
				export { checkBackgroundPersonalRule } from '../../test/integration/ai-workbench/backgroundPersonalRule.mjs';
				export { StudioFileChangesPart } from './workbench/contrib/chat/browser/widget/chatContentParts/studioFileChangesPart.js';
				export * from './workbench/contrib/aiChat/browser/studioStartReviewView.js';`,
			resolveDir: path.resolve('src/vs'),
		},
		bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'review', outfile: 'review.js',
		loader: { '.ttf': 'dataurl', '.png': 'dataurl' },
		tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } },
	});
	// A secure origin gives the request recorder Web Crypto. Fulfill the
	// navigation entirely in memory with the context still offline.
	const origin = 'https://review.invalid/';
	await page.route(origin, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }), { times: 1 });
	await page.goto(origin);
	await page.setContent(`<!doctype html><html lang="zh"><style>
		* { box-sizing: border-box; }
		[hidden] { display: none !important; }
		body { margin: 0; }
		main { min-height: 100vh; font: 13px -apple-system, BlinkMacSystemFont, sans-serif; background: var(--vscode-editor-background);
			--vscode-editor-background: #fff; --vscode-editor-foreground: #292929; --vscode-textLink-foreground: #005fb8;
			--vscode-chat-linesAddedForeground: #08772c; --vscode-chat-linesRemovedForeground: #ad2525;
			--vscode-focusBorder: var(--vscode-textLink-foreground); --vscode-widget-shadow: #0002; --monaco-monospace-font: monospace; }
		.vs-dark, .hc-black { --vscode-editor-background: #1f1f1f; --vscode-editor-foreground: #ddd;
			--vscode-chat-linesAddedForeground: #73c991; --vscode-chat-linesRemovedForeground: #ff8888; --vscode-textLink-foreground: #75beff; }
		.hc-black { --vscode-editor-background: #000; --vscode-editor-foreground: #fff; --vscode-contrastBorder: #6fc3df; --vscode-focusBorder: #f38518; }
	</style><main class="monaco-workbench"></main></html>`);
	await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith('.css')).text });
	await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith('.js')).text });
	await page.evaluate(() => {
		const icons = Object.entries(review.getCodiconFontCharacters());
		document.head.appendChild(document.createElement('style')).textContent = icons.map(([id, code]) =>
			'.codicon-' + CSS.escape(id) + '::before { content: "' + String.fromCodePoint(code) + '"; }').join('\n');
	});
}

function renderStart({ theme, counts, position, rules, personalRule, settings, model, policy, remaining, attachments }) {
	const host = document.querySelector('main');
	host.className = 'monaco-workbench ' + theme;
	const { files, deleted, both, reverted } = counts;
	const staged = Object.values(counts.staged).reduce((sum, n) => sum + n, 0);
	const changed = staged + counts.modified + counts.modeOnly + deleted - both - reverted;
	const baseline = {
		ok: true, kind: 'fingerprint', repository: 'a'.repeat(64), commit: 'dc0efb2bc8'.repeat(4),
		index: 'c'.repeat(64), fingerprint: 'd'.repeat(64), sourceIdentity: 'e'.repeat(64), tracked: files + deleted, staged, changed, ignored: 0,
	};
	const file = '8'.repeat(64), version = 'f'.repeat(64);
	const scope = { sources: ['included', 'included'], history: { original: 0, summary: 0, omitted: 0 }, toolResults: { original: 0, summary: 0, omitted: 0 } };
	const record = {
		v: 1, session: 1, request: 2, limited: false, baseline,
		sources: [{ kind: 'instruction', treatment: 'included' }, { kind: 'selection', treatment: 'included', variable: 0, line: 1, endLine: 1, bytes: 7 }],
		attempts: [{ sequence: 1, purpose: 'chat', provider: 'openai', stage: 'response', status: 200, messages: 2, textBytes: 256, images: 0, toolResults: 0, tools: 0, scope }],
		question: { v: 1, attempt: 1, version }, gitInputs: { v: 1, attempt: 1, versions: [{ variable: 0, query: { file, range: [1, 1, 1, 8] }, version }] },
	};
	const matches = [{ file, version, binding: '0'.repeat(64) }];
	if (model && model !== 'legacy') {
		record.modelInput = { v: 1, attempt: 1, route: '1'.repeat(64), parameters: '2'.repeat(64) };
		if (policy && policy !== 'legacy') {
			record.toolPolicy = { v: 1, attempt: 1, rules: '3'.repeat(64), commands: '4'.repeat(64) };
			record.attempts[0].tools = 3;
		}
		record.attempts[0].budget = { contextTokens: 32000, outputTokens: 512, estimatedInputTokens: 4096, inputLimitTokens: 31360 };
		if (!settings) { record.projectSettings = { v: 1, attempt: 1, root: 1, present: false, scope: '3'.repeat(64), version }; }
	}
	if (settings) {
		delete record.gitInputs;
		matches.length = 0;
		record.sources.length = scope.sources.length = 1;
		if (settings.present) {
			record.project = { version: 1, root: 1, model: 91734852, disabled: 2, source: 'user' };
		}
		if (settings.state !== 'legacy') {
			record.projectSettings = { v: 1, attempt: 1, root: 1, present: settings.present, scope: '1'.repeat(64), version };
		}
		if (settings.mixed) {
			record.projectMemory = { v: 1, attempt: 1, source: 1, version };
			record.sources.push({ kind: 'projectMemory', treatment: 'included', root: 1, identity: 3, count: 1, bytes: 144,
				projectId: '3'.repeat(64), storeId: '4'.repeat(64) });
			scope.sources.push('included');
		}
	}
	if (personalRule) {
		delete record.gitInputs;
		matches.length = 0;
		record.sources.length = 1;
		record.sources.push({ kind: 'rules', treatment: 'included' });
		if (personalRule.state !== 'legacy') {
			record.sources[1].bytes = 123;
			record.personalRule = { v: 1, attempt: 1, root: 1, source: 1, scope: '1'.repeat(64), version };
		}
		if (personalRule.mixed) {
			record.attempts[0].textBytes = 2048;
			if (personalRule.mixed !== 'adjacent') {
				record.sources.push({ kind: 'rules', treatment: 'included', document: 0, root: 1, disk: 9, resource: 2, identity: 6, line: 1, endLine: 1, bytes: 7 });
				record.gitContext = { v: 1, attempt: 1, versions: [{ source: 2, query: { file, range: [1, 1, 1, 8] }, version }] };
				matches.push({ file, version, binding: '0'.repeat(64) });
			}
			record.userMemory = { v: 1, attempt: 1, source: record.sources.length, scope: '2'.repeat(64), version };
			record.sources.push({ kind: 'memory', treatment: 'summary', count: 3, bytes: 512 });
			record.sources.push({ kind: 'excerpt', treatment: 'included', variable: 0 });
			record.sessionVersion = { sources: [{ version }] };
		}
		scope.sources = record.sources.map(source => source.treatment);
	}
	if (rules?.empty) {
		delete record.gitInputs;
		record.sources.length = scope.sources.length = 1;
		if (rules.mixed) {
			record.sources.push({ kind: 'rules', treatment: 'included', document: 0, root: 1, disk: 9, resource: 2, identity: 6, line: 1, endLine: 1, bytes: 7 });
			scope.sources.push('included');
			record.gitContext = { v: 1, attempt: 1, versions: [{ source: 1, query: { file, range: [1, 1, 1, 8] }, version }] };
		} else {
			matches.length = 0;
		}
		if (rules.state !== 'legacy') {
			record.localRules = { v: 2, attempt: 1, root: 1, scope: '1'.repeat(64), versions: [] };
		}
	} else if (rules) {
		const { mixed, state } = rules;
		delete record.gitInputs;
		record.sources.length = 1;
		for (let document = 0; document < (mixed ? 4 : 2); document++) {
			record.sources.push({ kind: 'rules', treatment: 'included', document, root: 1, disk: document + 9,
				resource: document + 2, identity: document + 6, line: 1, endLine: 1, bytes: mixed && !document ? 32 : 7 });
		}
		scope.sources = record.sources.map(source => source.treatment);
		if (mixed) {
			// Project template, local rules, then a Git-tracked AGENTS.md.
			record.project = { root: 1, version: 1, model: 42, source: 'user', disabled: 0 };
			record.projectTemplate = { v: 1, attempt: 1, source: 1, version };
			record.gitContext = { v: 1, attempt: 1, versions: [{ source: 4, query: { file, range: [1, 1, 1, 8] }, version }] };
		} else {
			matches.length = 0;
		}
		if (state !== 'legacy') {
			const versions = (mixed ? [2, 3] : [1, 2]).map(source => ({ source, version: String(source).repeat(64) }));
			record.localRules = { v: 1, attempt: 1, scope: '3'.repeat(64), versions };
		}
	}
	if (position) {
		const { state, cursor } = position;
		scope.sources[1] = 'path';
		record.sources[1] = { kind: 'editor', treatment: 'path', model: 1, version: 1, document: 0, root: 1, resource: 2, identity: 3, line: cursor[0], endLine: cursor[0] };
		delete record.gitInputs;
		if (state === 'legacy') { matches.length = 0; }
		else {
			record.gitContext = { v: 1, attempt: 1, versions: [{ source: 1, query: { file, cursor }, version, cursorScope: '1'.repeat(64) }] };
			if (state === 'different') { matches[0].version = '2'.repeat(64); }
			if (state === 'unavailable') { matches[0] = null; }
		}
	}
	if (attachments) {
		const selection = record.sources[1];
		selection.variable = 1;
		record.gitInputs.versions[0].variable = 1;
		record.sources.splice(1, 0, { kind: 'file', variable: 0, treatment: 'included', bytes: 18 });
		record.sources.push({ kind: 'history', treatment: 'included', count: 1 });
		scope.sources.push('included', 'included');
		scope.history.original = 1;
		baseline.untracked = 1;
		record.toolPolicy.v = 2;
		record.attempts[0].tools = 24;
		record.toolPolicy.builtIns = { prompt: version, definitions: Array.from({ length: 24 }, (_, n) => (n + 1).toString(16).padStart(64, '0')) };
	}
	if (remaining) {
		record.sources.length = 1;
		delete record.gitInputs;
		matches.length = 0;
		record.sources.push({ kind: 'retrieval', treatment: 'included', snippet: 1459831 },
			{ kind: 'memory', treatment: 'summary', count: 12 }, { kind: 'retrieval', treatment: 'included', snippet: 1939132 },
			{ kind: 'editor', treatment: 'path' }, { kind: 'projectMemory', treatment: 'omitted', projectId: file },
			{ kind: 'history', treatment: 'included', count: 2 }, { kind: 'supplement', treatment: 'included' });
		scope.history = { original: 1, summary: 0, omitted: 1 };
		scope.sources = ['included', 'included', 'summary', 'included', 'path', 'omitted', 'mixed', 'unknown'];
		if (remaining === 'failed') {
			record.attempts[0].status = 503;
			delete record.question;
		}
	}
	const ui = review.createStartReviewView(host, 1, true, () => record);
	ui.showQuestion(remaining === 'failed' ? 'unknown' : 'same');
	const checks = { template: record.projectTemplate && 'same', localRules: record.localRules && rules.state !== 'unknown' ? rules.state : undefined };
	if (model && model !== 'unknown') { checks.modelInput = model === 'legacy' ? 'bothChanged' : model; }
	if (policy && policy !== 'unknown') { checks.toolPolicy = policy === 'legacy' ? 'bothChanged' : policy; }
	if (record.projectSettings && !settings) { checks.projectSettings = 'same'; }
	if (settings && settings.state !== 'unknown') {
		// A stale observation must not create a row without both a receipt and a matching repository.
		checks.projectSettings = settings.state === 'moved' || settings.state === 'legacy' ? 'different' : settings.state;
	}
	if (record.projectMemory) { checks.memory = 'same'; }
	if (attachments) { checks.builtIns = 'same'; }
	if (record.personalRule && personalRule.state !== 'unknown') {
		checks.personalRule = { state: personalRule.state, button: ui.checkPersonalRule };
	}
	if (personalRule?.mixed) {
		checks.personal = { state: 'ready', button: ui.checkPersonal };
		checks.sessions = { state: 'ready', button: ui.checkSessions };
	}
	const current = settings?.state === 'moved' ? { ...baseline, repository: 'b'.repeat(64) } : { ...baseline };
	if (attachments) { delete current.untracked; }
	const result = review.showResult(ui.body, record, { baseline: current, matches }, remaining !== 'failed', checks);
	if (record.personalRule && personalRule.state !== 'ready' && result.personalRuleRow !== ui.body.querySelector('[data-part="personal-rule"]')) {
		throw new Error('Missing personal rule result focus target');
	}
	ui.caption.textContent = baseline.tracked + ' 个跟踪文件';
	ui.disclosure.hidden = !result.expected;
	ui.panel.hidden = !!attachments || !!position || !!rules || !!personalRule || !!settings || !!remaining;
	if (!ui.panel.hidden) {
		if (!result.expected || !result.selectionRow) { throw new Error('Missing selection in review fixture'); }
		result.selectionRow.append(ui.compareSelection);
		ui.selectionPanel.hidden = true;
		result.selectionRow.parentElement.after(ui.selectionPanel);
		ui.inspect.setAttribute('aria-expanded', 'true');
		review.showContents(ui.panel, counts);
	}
	ui.dialog.showModal();
	if (ui.panel.hidden) { ui.refresh.focus(); }
	else { ui.inspect.focus(); }
	return document.fonts.ready.then(() => undefined);
}

function renderFiles({ theme, multiple, duplicate }) {
	const host = document.querySelector('main');
	host.className = 'monaco-workbench ' + theme;
	host.style.padding = '12px';
	const folders = ['甲', '乙'].map((name, index) => ({
		index, name: duplicate === 'remote' ? 'demo' : duplicate === 'name' ? 'app' : duplicate === 'alias' ? '项目' : name,
		uri: duplicate === 'remote' ? review.URI.parse('remote://private-' + index + '/demo?PRIVATE')
			: review.URI.file('/sample/' + name + (duplicate === 'name' ? '/app' : '')),
	}));
	const workspace = {
		getWorkspaceFolder: uri => folders.find(f => f.uri.authority === uri.authority && uri.path.startsWith(f.uri.path + '/')),
		getWorkspace: () => ({ folders }),
	};
	const change = (name, studioChange, added, removed, index = 1) => ({ modifiedUri: review.URI.joinPath(folders[index].uri, 'src', name), studioChange, added, removed });
	const resources = [change('parser.ts', 'modified', 12, 3)];
	if (multiple) {
		resources.push(duplicate ? change('parser.ts', 'modified', 103, 0, 0) : change('parser.test.ts', 'created', 103, 0),
			change('legacy.ts', 'deleted', 0, 21));
	}
	const part = new review.StudioFileChangesPart({}, { resources, title: '已更改 ' + resources.length + ' 个文件' }, {}, {}, {}, workspace);
	host.append(part.domNode);
	return () => { part.dispose(); part.domNode.remove(); };
}

const single = { files: 1, bytes: 23, modified: 1, modeOnly: 0, deleted: 0, staged: { added: 0, modified: 1, modeOnly: 0, deleted: 0 }, both: 1, reverted: 0 };
const clean = { ...single, modified: 0, staged: { ...single.staged, modified: 0 }, both: 0 };
const removal = { ...clean, staged: { ...clean.staged, deleted: 1 } };
const absent = { ...clean, deleted: 1 };
const mixed = { files: 1500, bytes: 1624660, modified: 47, modeOnly: 11, deleted: 70, staged: { added: 16, modified: 32, modeOnly: 2, deleted: 2 }, both: 26, reverted: 12 };

// Hold the in-page setup operation across asynchronous file notifications
// and Web Crypto calls. Only transfer the ready handle. A failed setup must
// surface its original stack, and a stalled one must name the last stage.
async function openReview(page, options = {}) {
	const pending = await page.evaluateHandle(({ contents, options }) => {
		const entry = { done: false, stage: 'starting' };
		entry.opening = review.openRuleReview(contents, options, stage => { entry.stage = stage; });
		entry.opening.then(
			handle => { entry.handle = handle; entry.done = true; },
			error => { entry.error = error?.stack ?? String(error); entry.done = true; },
		);
		return entry;
	}, { contents: clean, options });
	try {
		const ready = await page.waitForFunction(entry => entry.done, pending, { timeout: 5000 });
		await ready.dispose();
		return await pending.evaluateHandle(entry => {
			if (entry.error !== undefined) { throw new Error(entry.error); }
			return entry.handle;
		});
	} catch (error) {
		const stage = await pending.evaluate(entry => entry.stage).catch(() => 'renderer unavailable');
		throw new Error('Review fixture failed while ' + stage + ' at width ' + page.viewportSize()?.width, { cause: error });
	} finally {
		await pending.dispose();
	}
}

export async function checkReviewLayout(page) {
	await fs.mkdir(output, { recursive: true });
	await loadComponents(page);
	const results = [];
	const check = async (name, root, selectors, scrollable = false) => {
		await root.evaluate(async node => {
			await node.ownerDocument.fonts.ready;
			await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		});
		const sizes = await root.evaluate(node => ({
			overflow: node.scrollWidth - node.clientWidth, scroll: node.scrollHeight - node.clientHeight,
			clipped: [...node.querySelectorAll('button')].filter(button => button.scrollWidth > button.clientWidth + 1).map(button => button.className),
		}));
		assert.ok(sizes.overflow <= 1 && (scrollable || sizes.scroll <= 1), name + ' ' + JSON.stringify(sizes));
		assert.deepEqual(sizes.clipped, [], name);
		const inspect = root.locator('.studio-start-inspect');
		if (await inspect.isVisible()) {
			assert.ok(await inspect.evaluate(button => {
				const left = button.firstElementChild.getBoundingClientRect();
				const right = button.lastElementChild.getBoundingClientRect();
				return Math.abs(left.top + left.height / 2 - right.top - right.height / 2) <= 1
					&& button.getBoundingClientRect().right - right.right <= 18;
			}), name + ' disclosure arrow detached from its label');
		}
		const appearance = await reviewAppearance(root, selectors);
		results.push({ name, ...page.viewportSize(), ...sizes, ...appearance });
		await page.screenshot({ path: path.join(output, name + '.png') });
	};
	for (const [name, width, height, theme, counts] of [
		['start-light', 600, 440, 'vs', single], ['start-dark', 600, 440, 'vs-dark', single],
		['start-hc', 625, 400, 'hc-black', single], ['start-compact', 375, 520, 'vs', single],
		['start-restored', 600, 440, 'vs', { ...single, bytes: 8, reverted: 1 }], ['start-clean', 415, 510, 'vs-dark', clean],
		['start-removal', 600, 440, 'vs', removal], ['start-absent', 600, 440, 'vs-dark', absent],
		['start-mixed', 600, 580, 'vs', mixed], ['start-scroll', 300, 220, 'hc-black', mixed],
	]) {
		await page.setViewportSize({ width, height });
		await page.evaluate(renderStart, { theme, counts });
		const dialog = page.locator('.studio-start-review');
		const panel = dialog.locator('.studio-start-contents');
		assert.equal(await dialog.locator('.studio-start-inspect:focus').count(), 1);
		assert.deepEqual(await panel.locator('dt').allTextContents(), ['已暂存', '未暂存']);
		assert.equal(await panel.locator('[data-overlap]').count(), Number(!!counts.both));
		assert.equal(await panel.locator('[data-reverted]').count(), Number(!!counts.reverted));
		if (counts.reverted) { assert.match(await panel.innerText(), /已与基准提交一致/); }
		const details = await panel.locator('dd').allTextContents();
		if (counts === mixed) {
			assert.deepEqual(details, ['新增16修改32仅执行权限2删除2', '修改47仅执行权限11删除70']);
			assert.match(await panel.innerText(), /26 个文件暂存后又有改动，其中 12 个已与基准提交一致/);
		} else if (counts === removal || counts === absent) {
			assert.deepEqual(details, counts === removal ? ['删除1', '无变化'] : ['无变化', '删除1']);
		} else {
			assert.deepEqual(details, counts === clean ? ['无变化', '无变化'] : ['修改1', '修改1']);
		}
		await check(name, dialog, ['.studio-start-contents dt', '.studio-start-contents dd > *', '.studio-start-contents small', 'footer'], name === 'start-scroll');
		if (name === 'start-scroll') {
			await page.keyboard.press('End');
			await page.waitForFunction(() => {
				const dialog = document.querySelector('dialog');
				return dialog.scrollTop > 0 && dialog.querySelector('footer').getBoundingClientRect().bottom <= dialog.getBoundingClientRect().bottom;
			}, undefined, { timeout: 2000 });
			assert.ok(await dialog.locator('header').evaluate(header => header.getBoundingClientRect().top >= 0));
		}
		await page.keyboard.press('Escape');
		assert.equal(await dialog.isVisible(), false);
		await dialog.evaluate(el => el.remove());
	}
	for (const theme of ['vs', 'vs-dark', 'hc-black']) {
		await page.setViewportSize({ width: 600, height: 440 });
		await page.evaluate(renderStart, { theme, counts: single, model: 'same', policy: 'same', attachments: true });
		const dialog = page.locator('.studio-start-review');
		assert.match(await dialog.innerText(), /有版本记录 1 \/ 2/);
		assert.match(await dialog.innerText(), /指令和 24 项工具定义/);
		assert.match(await dialog.innerText(), /历史问答未核验/);
		assert.match(await dialog.innerText(), /未跟踪文件未纳入/);
		await check('start-attachments-' + theme, dialog, ['h2', '[data-part="input-0"] > span', '[data-part="input-1"] > span', 'footer']);
		await page.keyboard.press('Escape');
		await dialog.evaluate(el => el.remove());
	}
	// Reuse identical coordinates and colors for a legacy record and a verified one.
	for (const [theme, width, height, states] of [
		...['vs', 'vs-dark'].flatMap(theme => [1250, 600].map(width => [theme, width, width === 600 ? 440 : 800, ['legacy', 'same']])),
		['hc-black', 625, 400, ['same', 'different']], ['vs-dark', 375, 520, ['same', 'unavailable']],
	]) {
		await page.setViewportSize({ width, height });
		for (const state of states) {
			const cursor = width === 375 ? [128406, 2048] : [2, 3];
			await page.evaluate(renderStart, { theme, counts: clean, position: { state, cursor } });
			const dialog = page.locator('.studio-start-review');
			const row = dialog.locator('[data-part="context-0"]');
			assert.equal(await dialog.locator('.studio-start-compare').count(), 0);
			const text = await dialog.innerText();
			assert.doesNotMatch(text, /编辑器选区|[0-9a-f]{16,}|file:\/\//);
			const selectors = ['.studio-start-question', 'footer'];
			if (state === 'legacy') {
				assert.equal(await row.count(), 0);
				assert.match(text, /编辑器上下文未核验 · 仅路径和光标 1 项/);
				assert.equal(await dialog.locator('.studio-start-unverified').count(), 0);
			} else {
				assert.equal(await row.getAttribute('data-state'), state);
				assert.ok(text.includes('编辑器光标') && text.includes('第 ' + cursor[0] + ' 行，第 ' + cursor[1] + ' 列 · 未发送选区'), text);
				assert.equal(await dialog.locator('.studio-start-inspect').isVisible(), state === 'same');
				if (state === 'same') { assert.match(await row.innerText(), /版本一致/); }
				if (state === 'different') { assert.match(text, /无法定位原光标/); }
				if (state === 'unavailable') { assert.match(text, /无法核对原位置/); }
				selectors.push('.studio-start-files dt', '.studio-start-files dd small');
			}
			if (width === 375) {
				const footer = await dialog.locator('footer').evaluate(el => Array.from(el.children, node => ({
					lines: node.offsetHeight / parseFloat(getComputedStyle(node).lineHeight), top: node.offsetTop,
				})));
				assert.deepEqual(footer.map(item => item.lines), [1, 1]);
				assert.ok(footer[1].top > footer[0].top, 'Keep each short sentence intact in a narrow review');
			}
			await check('cursor-' + state + '-' + theme + '-' + width, dialog, selectors);
			await page.keyboard.press('Escape');
			assert.equal(await dialog.isVisible(), false);
			await dialog.evaluate(el => el.remove());
		}
	}
	for (const [theme, width, height, states, mixed = true] of [
		...['vs', 'vs-dark'].flatMap(theme => [1250, 600].map(width => [theme, width, width === 600 ? 440 : 800, ['same']])),
		['hc-black', 625, 400, ['same', 'different']], ['vs-dark', 375, 520, ['same', 'unavailable', 'legacy']],
		['vs-dark', 375, 520, ['unknown'], false],
	]) {
		await page.setViewportSize({ width, height });
		for (const state of states) {
			await page.evaluate(renderStart, { theme, counts: clean, rules: { state, mixed } });
			const dialog = page.locator('.studio-start-review');
			const row = dialog.locator('[data-part="local-rules"]');
			const text = await dialog.innerText();
			assert.doesNotMatch(text, /[0-9a-f]{16,}|file:\/\//);
			assert.equal(await dialog.locator('.studio-start-refresh:focus').count(), 1);
			if (state === 'legacy') {
				assert.equal(await row.count(), 0);
				assert.match(text, /规则或模板未核验 · 已加入 2 项/);
			} else {
				const labels = mixed ? ['项目提示模板', '本地规则', '项目规则'] : ['本地规则'];
				assert.deepEqual(await dialog.locator('.studio-start-files dt').allTextContents(), labels);
				assert.doesNotMatch(text, /规则或模板未核验/);
				assert.equal(await row.getAttribute('data-state'), state);
				assert.equal(await row.locator('small').innerText(), '.ai-studio/rules · 本轮 2 份');
				assert.equal(await row.locator(':scope > span').innerText(), { same: '一致', different: '已变化', unavailable: '不可用', unknown: '无法核对' }[state]);
				assert.equal(await dialog.locator('.studio-start-inspect').isVisible(), state === 'same');
				if (state === 'different') { assert.match(text, /本地规则文件有增减或内容变化/); }
				if (state === 'unavailable') { assert.match(text, /无法核对原请求中的本地规则/); }
			}
			await check('rules-' + state + '-' + theme + '-' + width, dialog, ['.studio-start-files dt', '.studio-start-files dd small', '.studio-start-files dd > span', 'footer']);
			await page.keyboard.press('Escape');
			assert.equal(await dialog.isVisible(), false);
			await dialog.evaluate(el => el.remove());
		}
	}
	// An absent rule was never a submitted source. Keep the ordinary
	// unchanged view identical, even alongside a tracked project rule.
	for (const [theme, width, height, mixed = false] of [
		...['vs', 'vs-dark'].flatMap(theme => [[theme, 1250, 800], [theme, 600, 440]]),
		['hc-black', 625, 400], ['vs-dark', 375, 520], ['vs', 600, 440, true],
	]) {
		await page.setViewportSize({ width, height });
		let legacy;
		const states = ['legacy', 'same', 'different'];
		if (width === 375) { states.push('unavailable', 'unknown'); }
		for (const state of states) {
			await page.evaluate(renderStart, { theme, counts: clean, rules: { state, empty: true, mixed } });
			const dialog = page.locator('.studio-start-review');
			const row = dialog.locator('[data-part="local-rules"]');
			const text = await dialog.innerText();
			assert.doesNotMatch(text, /[0-9a-f]{16,}|file:\/\//);
			assert.equal(await dialog.locator('.studio-start-automatic').count(), mixed ? 1 : 0);
			assert.deepEqual(await dialog.locator('.studio-start-files dt').allTextContents(), mixed ? ['项目规则'] : []);
			const quiet = state === 'legacy' || state === 'same';
			assert.equal(await dialog.locator('.studio-start-inspect').isVisible(), quiet);
			const selectors = ['.studio-start-question', 'footer'];
			if (quiet) {
				assert.equal(await row.count(), 0);
				assert.doesNotMatch(text, /本地规则|\.ai-studio\/rules/);
				if (state === 'legacy') { legacy = text; }
				else { assert.equal(text, legacy); }
			} else {
				assert.equal(await row.getAttribute('data-state'), state);
				assert.equal(await row.locator('small').innerText(), '.ai-studio/rules · 本轮无');
				assert.equal(await row.locator(':scope > span').innerText(), { different: '已变化', unavailable: '不可用', unknown: '无法核对' }[state]);
				const banner = dialog.locator('.studio-start-notice');
				assert.equal(await banner.getAttribute('data-kind'), state === 'different' ? 'changed' : 'incomplete');
				selectors.push('.studio-start-notice strong', '[data-part="local-rules"] small', '[data-part="local-rules"] > span');
				if (state === 'different') {
					assert.match(await banner.innerText(), /本轮未使用本地规则，项目中已新增规则文件/);
					selectors.push('.studio-start-notice small');
				} else {
					assert.match(await banner.innerText(), /无法确认项目是否新增了本地规则/);
					assert.doesNotMatch(text, /已变化|已新增规则/);
				}
			}
			await check('empty-' + (mixed ? 'mixed-' : '') + state + '-' + theme + '-' + width, dialog, selectors);
			await page.keyboard.press('Escape');
			assert.equal(await dialog.isVisible(), false);
			await dialog.evaluate(el => el.remove());
		}
	}
	await checkPersonalRuleLayout(page, check);
	await checkProjectSettingsLayout(page, check);
	await checkModelInputLayout(page, check);
	await checkPolicyLayout(page, check);
	await checkRemainingContext(page, check);
	for (const [name, width, theme, multiple, duplicate] of [
		['files-light', 750, 'vs', false], ['files-dark', 600, 'vs-dark', false], ['files-mixed', 600, 'vs', true],
		['files-narrow', 330, 'vs-dark', true], ['files-hc', 280, 'hc-black', true],
		['files-same-folder', 600, 'vs', true, 'name'], ['files-same-narrow', 330, 'vs-dark', true, 'name'],
		['files-same-alias', 280, 'hc-black', true, 'alias'], ['files-same-remote', 375, 'vs', true, 'remote'],
	]) {
		await page.setViewportSize({ width, height: multiple ? 272 : 130 });
		const dispose = await page.evaluateHandle(renderFiles, { theme, multiple, duplicate });
		const card = page.locator('.studio-file-changes');
		const file = card.locator('.studio-files-file').first();
		assert.equal(await file.locator('.studio-files-name').innerText(), 'parser.ts');
		if (duplicate) {
			const labels = duplicate === 'alias' ? ['项目（乙）', '项目（甲）'] : duplicate === 'name' ? ['乙/app', '甲/app'] : ['demo（目录 2）', 'demo（目录 1）'];
			await card.locator('.studio-files-review').focus();
			for (const [index, label] of labels.entries()) {
				const button = card.locator('.studio-files-file').nth(index);
				const diff = card.locator('.studio-files-diff').nth(index);
				const path = label + ' / src / parser.ts';
				assert.equal(await button.locator('.studio-files-name').innerText(), 'parser.ts');
				assert.equal(await button.locator('.studio-files-dir').innerText(), label + ' / src');
				assert.ok((await button.getAttribute('aria-label')).includes(path));
				if (duplicate === 'remote') { assert.equal(await button.getAttribute('title'), path); }
				assert.ok(await button.locator('.studio-files-dir').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
				await page.keyboard.press('Tab');
				assert.ok(await button.evaluate(el => el.matches(':focus-visible')));
				await page.keyboard.press('Tab');
				assert.ok(await diff.evaluate(el => el.matches(':focus-visible')));
				assert.ok((await diff.getAttribute('aria-label')).includes(path));
				assert.ok((await diff.getAttribute('title')).includes(path));
			}
			await page.keyboard.press('Shift+Tab');
			assert.ok(await card.locator('.studio-files-file').nth(1).evaluate(el => el.matches(':focus-visible')));
			assert.doesNotMatch(await card.innerText(), /private-|PRIVATE|sample/);
		} else { assert.equal(await file.locator('.studio-files-dir').innerText(), '乙 / src'); }
		assert.ok(await file.evaluate(button => button.querySelector('.studio-files-dir').getBoundingClientRect().top >= button.querySelector('.studio-files-name').getBoundingClientRect().bottom));
		await check(name, card, ['.studio-files-name', '.studio-files-dir', '.studio-files-review', '.studio-files-compare', '.studio-files-added', '.studio-files-removed']);
		const toggle = card.locator('.studio-files-toggle');
		await toggle.press('Enter');
		assert.equal(await card.locator('.studio-files-body').isVisible(), false);
		assert.equal(await toggle.locator('.studio-files-total').innerText().then(t => t.replace(/\s/g, '')), multiple ? '+115−24' : '+12−3');
		assert.ok(await toggle.evaluate(node => node.getBoundingClientRect().right <= innerWidth && node.scrollWidth <= node.clientWidth + 1));
		await page.keyboard.press('Space');
		assert.ok(await file.isVisible());
		await dispose.evaluate(cleanup => cleanup());
		await dispose.dispose();
	}
	const interaction = await checkRuleInteraction(page, check);
	const emptyInteraction = await checkEmptyRuleInteraction(page, check);
	const sessionRuleInteraction = await checkSessionRuleInteraction(page, check);
	const rootRuleInteraction = await checkRootRuleInteraction(page, check);
	const directoryRuleInteraction = await checkDirectoryRuleInteraction(page, check);
	const personalInteraction = await checkPersonalRuleInteraction(page, check);
	const emptyGlobalInteraction = await checkEmptyGlobalInteraction(page, check);
	const settingsInteraction = await checkSettingsInteraction(page, check);
	const modelInteraction = await checkModelInteraction(page, check);
	const teamInteraction = await checkTeamInteraction(page, check);
	const skillInteraction = await checkSkillInteraction(page, check);
	const policyInteraction = await checkPolicyInteraction(page, check);
	const builtInInteraction = await checkBuiltInInteraction(page, check);
	const background = await page.evaluate(() => review.checkBackgroundPersonalRule());
	const report = { renderer: 'headless', fixtures: true, results, interaction, emptyInteraction, sessionRuleInteraction, rootRuleInteraction, directoryRuleInteraction, personalInteraction, emptyGlobalInteraction, settingsInteraction, modelInteraction, teamInteraction, skillInteraction, policyInteraction, builtInInteraction, background };
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
	console.log(results.length + ' offline layout checks passed in ' + output);
}

async function checkRemainingContext(page, check) {
	for (const [theme, width, height, remaining = 'mixed'] of [
		...['vs', 'vs-dark'].flatMap(theme => [[theme, 1250, 800], [theme, 600, 440]]),
		['hc-black', 625, 400], ['hc-light', 600, 440], ['vs-dark', 375, 520],
		['vs', 600, 440, 'failed'], ['vs-dark', 375, 520, 'failed'],
	]) {
		await page.setViewportSize({ width, height });
		await page.evaluate(renderStart, { theme, counts: clean, remaining });
		const dialog = page.locator('.studio-start-review');
		const group = dialog.locator('.studio-start-unverified');
		const summary = group.locator('summary');
		const name = 'context-' + remaining + '-' + theme + '-' + width;
		assert.equal(await summary.innerText(), '有 7 项上下文未核验');
		assert.ok(await group.locator('dl').isHidden());
		await summary.focus();
		await check(name, dialog, ['.studio-start-unverified summary', 'footer']);
		await page.keyboard.press('Enter');
		assert.ok(await summary.evaluate(node => node.matches(':focus')));
		assert.deepEqual(await group.locator('dt').allTextContents(), ['检索片段', '用户记忆', '编辑器上下文', '项目记忆', '历史问答', '补充消息']);
		assert.deepEqual(await group.locator('dd').allTextContents(), remaining === 'mixed'
			? ['已加入 2 项', '仅摘要 1 项', '仅路径和光标 1 项', '成功请求未含 1 项', '仅部分内容 1 项', '记录不足 1 项']
			: ['记录不足 2 项', ...Array(5).fill('记录不足 1 项')]);
		assert.doesNotMatch(await group.innerHTML(), /1459831|1939132|[a-f0-9]{16,}|file:\/\/|工作树|已核验/);
		assert.ok(await summary.evaluate(node => node.getBoundingClientRect().height >= 28));
		assert.equal(await dialog.locator('.studio-start-question').getAttribute('data-state'), remaining === 'failed' ? 'unknown' : 'same');
		assert.equal(await summary.locator('small').innerText(), remaining === 'failed' ? '输入记录不足' : '以成功请求为准');
		await check(name + '-open', dialog, ['.studio-start-unverified dt', '.studio-start-unverified dd', '.studio-start-unverified small']);
		await page.keyboard.press('Space');
		assert.ok(await group.locator('dl').isHidden());
		assert.ok(await summary.evaluate(node => node.matches(':focus')));
		await page.keyboard.press('Escape');
		assert.equal(await dialog.isVisible(), false);
		await dialog.evaluate(el => el.remove());
	}
}

async function checkPolicyLayout(page, check) {
	for (const [theme, width, height] of [
		...['vs', 'vs-dark'].flatMap(theme => [[theme, 1250, 800], [theme, 600, 440]]),
		['hc-black', 625, 400], ['vs-dark', 375, 520],
	]) {
		await page.setViewportSize({ width, height });
		const cases = ['legacy', 'same', 'rulesChanged', 'commandsChanged', 'bothChanged', 'unavailable'].map(policy => [policy, 'same', 'same']);
		if (width === 375) { cases.push(['unknown', 'same', 'same'], ['rulesChanged', 'moved', 'same'], ['bothChanged', 'same', 'modelChanged']); }
		for (const [policy, state, model] of cases) {
			await page.evaluate(renderStart, { theme, counts: clean, settings: { state, present: false }, model, policy });
			const dialog = page.locator('.studio-start-review');
			const row = dialog.locator('[data-part="tool-policy"]');
			const notice = dialog.locator('.studio-start-notice');
			const selectors = ['.studio-start-question', 'footer'];
			assert.equal(await dialog.locator('.studio-start-inspect').isVisible(), state === 'same');
			assert.doesNotMatch(await dialog.innerHTML(), /[0-9a-f]{16,}|write_file|read_file|ai\.command|ai\.toolPermissions|PRIVATE/i);
			if (policy === 'legacy' || state === 'moved') {
				assert.equal(await row.count(), 0);
			} else {
				const changed = policy.endsWith('Changed');
				assert.equal(await row.getAttribute('data-state'), changed ? 'different' : policy);
				const detail = { rulesChanged: '内置工具规则', commandsChanged: '命令审批或沙箱', bothChanged: '工具规则和命令设置' }[policy];
				assert.equal(await row.locator('small').innerText(), detail ?? '内置工具与命令');
				selectors.push('[data-part="tool-policy"] small', '[data-part="tool-policy"] > span');
				if (policy === 'same') {
					assert.equal(await notice.count(), 0);
				} else {
					assert.equal(await notice.getAttribute('data-kind'), changed ? 'changed' : 'incomplete');
					assert.match(await notice.innerText(), model === 'modelChanged' ? /模型和权限设置均/ : changed ? /当前权限设置与原请求不同/ : /无法核对原请求的权限设置/);
					selectors.push('.studio-start-notice strong');
				}
			}
			await check('policy-' + [policy, state, model, theme, width].join('-'), dialog, selectors);
			await page.keyboard.press('Escape');
			assert.ok(!await dialog.isVisible());
			await dialog.evaluate(el => el.remove());
		}
	}
}

async function checkBuiltInInteraction(page, check) {
	const state = await openReview(page, { initiallyEmpty: true, settings: false, withModel: true, withPolicy: 'static' });
	const count = await state.evaluate(s => s.builtInCount());
	assert.ok(count > 1);
	const dialog = page.locator('.studio-start-review');
	const refresh = dialog.locator('.studio-start-refresh');
	const inspect = dialog.locator('.studio-start-inspect');
	const row = dialog.locator('[data-part="built-in-input"]');
	const notice = dialog.locator('.studio-start-notice');
	await row.waitFor({ timeout: 3000 });
	const versions = { same: '指令和 ' + count + ' 项工具定义', prompt: '基础指令', tools: '工具定义', both: '基础指令和工具定义' };
	for (const [theme, width, height] of [
		...['vs', 'vs-dark'].flatMap(theme => [[theme, 1250, 800], [theme, 600, 440]]),
		['hc-black', 625, 400], ['vs-dark', 375, 520],
	]) {
		await page.setViewportSize({ width, height });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		for (const [kind, label] of Object.entries(versions)) {
			await state.evaluate((s, kind) => s.previousVersion(kind), kind);
			await refresh.press('Enter');
			await dialog.locator('[data-part="built-in-input"][data-state="' + (kind === 'same' ? 'same' : 'different') + '"]').waitFor({ timeout: 3000 });
			assert.equal(await row.locator('small').innerText(), label);
			assert.equal(await dialog.locator('[data-part="tool-policy"]').getAttribute('data-state'), 'same');
			assert.ok(await inspect.isVisible());
			assert.doesNotMatch(await dialog.innerHTML(), /PRIVATE|[0-9a-f]{16,}|read_file|write_file|input_schema|system_prompt/i);
			const selectors = ['[data-part="built-in-input"] small', '[data-part="built-in-input"] > span', 'footer'];
			if (kind === 'same') {
				assert.equal(await notice.count(), 0);
			} else {
				assert.equal(await notice.locator('strong').innerText(), label + '与原请求不同');
				selectors.push('.studio-start-notice strong');
			}
			await check('built-in-' + [kind, theme, width].join('-'), dialog, selectors);
		}
	}
	const before = await state.evaluate(s => s.requests());
	await state.evaluate(s => s.previousVersion('legacy'));
	await inspect.press('Enter');
	await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
	assert.equal(await row.count(), 0);
	assert.equal(await state.evaluate(s => s.requests()), before);
	await refresh.press('Space');
	await dialog.locator('[data-part="tool-policy"][data-state="same"]').waitFor({ timeout: 3000 });
	assert.equal(await row.count(), 0);
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached', timeout: 3000 });
	await state.evaluate(s => s.finish());
	await state.dispose();
	return { source: 'in-memory', count, versions: Object.keys(versions), legacy: true, stale: true };
}

async function checkPolicyInteraction(page, check) {
	await page.setViewportSize({ width: 600, height: 440 });
	const state = await openReview(page, { initiallyEmpty: true, settings: false, withModel: true, withPolicy: true });
	const dialog = page.locator('.studio-start-review');
	const inspect = dialog.locator('.studio-start-inspect');
	const refresh = dialog.locator('.studio-start-refresh');
	const row = dialog.locator('[data-part="tool-policy"]');
	const stale = dialog.locator('[data-kind="source"]');
	const counts = () => state.evaluate(s => [s.requests(), s.configReads(), s.reads()]);
	const expect = async (status, detail) => {
		await dialog.locator('[data-part="tool-policy"][data-state="' + status + '"]').waitFor({ timeout: 3000 });
		if (detail) { assert.equal(await row.locator('small').innerText(), detail); }
		assert.doesNotMatch(await dialog.innerHTML(), /PRIVATE|[0-9a-f]{16,}|read_file|edit_file/);
		assert.ok(await inspect.isVisible());
	};
	await expect('same', '内置工具与命令');
	await state.evaluate(s => s.updatePolicy('external'));
	await inspect.press('Enter');
	await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
	const steps = [
		['write', 'different', '内置工具规则'], ['approval', 'different', '工具规则和命令设置'],
		['reset', 'same'], ['sandbox', 'different', '命令审批或沙箱'], ['invalid', 'unavailable'], ['reset', 'same'],
	];
	for (const [action, expected, detail] of steps) {
		const before = await counts();
		await state.evaluate((s, action) => s.updatePolicy(action), action);
		await stale.waitFor({ timeout: 3000 });
		assert.match(await stale.innerText(), /工具权限或命令设置已更新/);
		assert.equal(await row.count(), 0);
		assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
		assert.ok(await refresh.evaluate(el => el.matches(':focus')));
		assert.deepEqual(await counts(), before);
		await refresh.press('Space');
		await expect(expected, detail);
		if (action === 'write' || action === 'sandbox') {
			await check('policy-live-' + action, dialog, ['.studio-start-notice strong', '[data-part="tool-policy"] small', 'footer']);
		}
	}
	const before = await counts();
	await state.evaluate(s => s.updatePolicy('write', true));
	await inspect.press('Enter');
	await stale.waitFor({ timeout: 3000 });
	assert.deepEqual(await counts(), before);
	await refresh.press('Enter');
	await expect('different', '内置工具规则');
	await state.evaluate(s => s.deny());
	assert.equal(await row.count(), 0);
	assert.ok(!await inspect.isVisible());
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached', timeout: 3000 });
	await state.evaluate(s => s.finish());
	await state.dispose();
	return { source: 'in-memory', steps, silentChange: true, readRevocation: true };
}

async function checkModelInputLayout(page, check) {
	for (const [theme, width, height] of [['vs', 600, 440], ['vs-dark', 600, 440], ['hc-black', 625, 400]]) {
		await page.setViewportSize({ width, height });
		await page.evaluate(renderStart, { theme, counts: single, model: 'same' });
		const dialog = page.locator('.studio-start-review');
		assert.equal(await dialog.locator('.studio-start-inspect:focus').count(), 1);
		assert.ok(await dialog.locator('.studio-start-compare').isVisible());
		await check('model-expanded-' + theme + '-' + width, dialog, [
			'[data-part="model-input"] small', '[data-part="model-input"] > span', '.studio-start-contents dt', 'footer',
		]);
		assert.ok(await dialog.evaluate(node => node.querySelector('footer').getBoundingClientRect().bottom <= node.getBoundingClientRect().bottom));
		await page.keyboard.press('Escape');
		assert.equal(await dialog.isVisible(), false);
		await dialog.evaluate(el => el.remove());
	}
	for (const [theme, width, height, present = false] of [
		...['vs', 'vs-dark'].flatMap(theme => [[theme, 1250, 800], [theme, 600, 440]]),
		['hc-black', 625, 400], ['vs-dark', 375, 520], ['vs', 600, 440, true],
	]) {
		await page.setViewportSize({ width, height });
		const cases = ['legacy', 'same', 'modelChanged', 'parametersChanged', 'bothChanged', 'unavailable'].map(model => [model, 'same']);
		if (width === 375) { cases.push(['unknown', 'same'], ['bothChanged', 'moved']); }
		if (present) { cases.push(['unavailable', 'different'], ['bothChanged', 'unavailable']); }
		for (const [model, state] of cases) {
			await page.evaluate(renderStart, { theme, counts: clean, settings: { state, present }, model });
			const dialog = page.locator('.studio-start-review');
			const row = dialog.locator('[data-part="model-input"]');
			const banner = dialog.locator('.studio-start-notice');
			const selectors = ['.studio-start-question', 'footer'];
			assert.doesNotMatch(await dialog.innerHTML(), /[0-9a-f]{16,}|91734852|openai|file:\/\/|https?:\/\//i);
			assert.equal(await dialog.locator('.studio-start-automatic').count(), 0);
			assert.equal(await dialog.locator('.studio-start-inspect').isVisible(), state === 'same');
			assert.ok(await dialog.locator('.studio-start-refresh').evaluate(node => node.matches(':focus')));
			if (model === 'legacy' || state === 'moved') {
				assert.equal(await row.count(), 0);
				assert.doesNotMatch(await dialog.innerText(), /模型/);
			} else {
				const detail = {
					same: '与原请求', modelChanged: '模型或连接', parametersChanged: '生成参数',
					bothChanged: '模型或连接及生成参数', unavailable: '原请求', unknown: '原请求',
				}[model];
				const status = model.endsWith('Changed') ? 'different' : model;
				assert.equal(await row.getAttribute('data-state'), status);
				assert.equal(await row.evaluate(node => node.previousElementSibling.textContent), '模型与参数');
				assert.equal(await row.locator('small').innerText(), detail);
				assert.equal(await row.locator(':scope > span').innerText(), { same: '一致', different: '已变化', unavailable: '无法核对', unknown: '无法核对' }[status]);
				assert.ok(await row.evaluate(node => node.clientHeight <= parseFloat(getComputedStyle(node).lineHeight) + 1), 'Keep model status on one line');
				selectors.push('[data-part="model-input"] small', '[data-part="model-input"] > span');
			}
			if (state === 'same' && (model === 'legacy' || model === 'same')) {
				assert.equal(await banner.count(), 0);
			} else {
				const title = await banner.innerText();
				if (state === 'moved') { assert.match(title, /仓库已更换/); }
				else if (state === 'different') { assert.match(title, /配置已修改/); }
				else if (state === 'unavailable') { assert.match(title, /无法核对原来的项目配置文件/); }
				else {
					const changed = model.endsWith('Changed');
					assert.equal(await banner.getAttribute('data-kind'), changed ? 'changed' : 'incomplete');
					assert.match(title, changed ? /当前模型设置与原请求不同/ : /无法核对原请求的模型设置/);
				}
				selectors.push('.studio-start-notice strong');
			}
			const name = 'model-' + (present ? 'project-' : '') + (state === 'same' ? '' : state + '-') + model + '-' + theme + '-' + width;
			await check(name, dialog, selectors);
			await page.keyboard.press('Escape');
			assert.equal(await dialog.isVisible(), false);
			await dialog.evaluate(el => el.remove());
		}
	}
}

async function checkProjectSettingsLayout(page, check) {
	for (const [theme, width, height, mixed = false] of [
		...['vs', 'vs-dark'].flatMap(theme => [[theme, 1250, 800], [theme, 600, 440]]),
		['hc-black', 625, 400], ['vs-dark', 375, 520], ['vs', 600, 440, true],
	]) {
		await page.setViewportSize({ width, height });
		const cases = [['legacy', true], ['legacy', false], ['same', true], ['same', false], ['different', true], ['different', false]];
		if (width === 375) { cases.push(['unknown', true], ['unknown', false], ['unavailable', true], ['unavailable', false], ['moved', true]); }
		let legacy;
		for (const [state, present] of cases) {
			await page.evaluate(renderStart, { theme, counts: clean, settings: { state, present, mixed } });
			const dialog = page.locator('.studio-start-review');
			const row = dialog.locator('[data-part="project-settings"]');
			const banner = dialog.locator('.studio-start-notice');
			const text = await dialog.innerText();
			const selectors = ['.studio-start-question', 'footer'];
			assert.doesNotMatch(await dialog.innerHTML(), /[0-9a-f]{16,}|91734852|file:\/\/|\.ai-studio/i);
			assert.deepEqual(await dialog.locator('.studio-start-files dt').allTextContents(), mixed ? ['项目记忆'] : []);
			assert.equal(await dialog.locator('.studio-start-automatic').count(), mixed ? 1 : 0);
			assert.equal(await dialog.locator('.studio-start-inspect').isVisible(), state === 'legacy' || state === 'same');
			assert.ok(await dialog.locator('.studio-start-refresh').evaluate(node => node.matches(':focus')));
			if (state === 'moved') {
				assert.equal(await row.count(), 0);
				assert.match(text, /仓库已更换/);
				assert.doesNotMatch(text, /项目配置/);
			} else if (state === 'legacy' || (!present && state === 'same')) {
				assert.equal(await row.count(), 0);
				assert.doesNotMatch(text, /项目配置/);
				legacy ??= text;
				assert.equal(text, legacy);
			} else {
				assert.equal(await row.getAttribute('data-state'), state);
				assert.equal(await row.evaluate(node => node.previousElementSibling.textContent), '项目配置');
				assert.equal(await row.locator('small').innerText(), present ? '原配置禁用 2 个工具' : '本轮无');
				assert.equal(await row.locator(':scope > span').innerText(), { same: '一致', different: '已变化', unavailable: '不可用', unknown: '无法核对' }[state]);
				selectors.push('[data-part="project-settings"] small', '[data-part="project-settings"] > span');
				if (state === 'same') {
					assert.equal(await banner.count(), 0);
				} else {
					selectors.push('.studio-start-notice strong');
					assert.equal(await banner.getAttribute('data-kind'), state === 'different' ? 'changed' : 'incomplete');
					if (state === 'different') {
						assert.match(await banner.innerText(), present ? /配置已修改.*工具限制/ : /当前项目已新增配置文件/);
						selectors.push('.studio-start-notice small');
					} else {
						assert.match(await banner.innerText(), present ? /请确认配置文件仍存在且可读取/ : /无法确认项目是否新增了配置文件/);
						if (present) { selectors.push('.studio-start-notice small'); }
						assert.doesNotMatch(text, /已变化|已新增/);
					}
				}
			}
			const name = 'settings-' + (mixed ? 'mixed-' : '') + (present ? '' : 'absent-') + state + '-' + theme + '-' + width;
			await check(name, dialog, selectors);
			await page.keyboard.press('Escape');
			assert.equal(await dialog.isVisible(), false);
			await dialog.evaluate(el => el.remove());
		}
	}
}

async function checkPersonalRuleLayout(page, check) {
	for (const [theme, width, height, mixed = ''] of [
		...['vs', 'vs-dark'].flatMap(theme => [[theme, 1250, 800], [theme, 600, 440]]),
		['hc-black', 625, 400], ['vs-dark', 375, 520],
		['vs', 600, 440, 'mixed'], ['vs-dark', 375, 520, 'mixed'], ['vs-dark', 600, 440, 'adjacent'],
	]) {
		await page.setViewportSize({ width, height });
		const states = mixed ? ['ready', 'same'] : ['legacy', 'ready', 'same'];
		if (!mixed && (width === 375 || width === 600)) { states.push('different', 'unavailable', 'unknown'); }
		for (const state of states) {
			await page.evaluate(renderStart, { theme, counts: clean, personalRule: { state, mixed } });
			const dialog = page.locator('.studio-start-review');
			const row = dialog.locator('[data-part="personal-rule"]');
			const text = await dialog.innerText();
			const selectors = ['.studio-start-question', 'footer'];
			assert.doesNotMatch(await dialog.innerHTML(), /[0-9a-f]{16,}|file:\/\/|\.ai-studio|CLAUDE\.md/i);
			assert.equal(await dialog.locator('.studio-start-inspect').isVisible(), state === 'same' || state === 'legacy');
			if (state === 'legacy') {
				assert.equal(await row.count(), 0);
				assert.doesNotMatch(text, /全局规则/);
				assert.match(text, /规则或模板未核验 · 已加入 1 项/);
			} else {
				assert.doesNotMatch(text, /规则或模板未核验/);
				const labels = ['全局规则'];
				if (mixed === 'mixed') { labels.push('项目规则'); }
				if (mixed) { labels.push('用户记忆摘要'); }
				assert.deepEqual(await dialog.locator('.studio-start-automatic + dl dt').allTextContents(), labels);
				assert.equal(await row.getAttribute('data-state'), state);
				assert.equal(await row.locator('small').innerText(), '当时发送 123 字节');
				selectors.push('.studio-start-files dt', '[data-part="personal-rule"] small');
				assert.match(await dialog.locator('footer').innerText(), mixed ? /点击后才读取对应文件/ : /点击「核对全局规则」后才读取/);
				if (mixed) {
					selectors.push('.studio-start-check-memory', '.studio-start-check-sessions');
					assert.equal(await dialog.locator('[data-part="user-memory"]').getAttribute('data-state'), 'ready');
					assert.ok(await dialog.locator('.studio-start-files button').evaluateAll(buttons => buttons.every((button, index) =>
						!index || button.getBoundingClientRect().top - buttons[index - 1].getBoundingClientRect().bottom >= 4
					)), 'Keep room between adjacent focus outlines');
				}
				if (state === 'ready') {
					selectors.push('.studio-start-check-personal-rule');
					const button = row.getByRole('button', { name: '核对全局规则', exact: true });
					assert.match(await button.getAttribute('title'), /仅在本机核对/);
					for (const label of ['关闭核对', ...(mixed ? ['核对引用内容'] : []), '核对全局规则', ...(mixed ? ['核对记忆摘要'] : [])]) {
						await page.keyboard.press('Tab');
						assert.ok(await dialog.getByRole('button', { name: label, exact: true }).evaluate(node => node.matches(':focus')));
					}
				} else {
					selectors.push('[data-part="personal-rule"] > span');
					assert.equal(await row.locator('button').count(), 0);
					assert.equal(await row.locator(':scope > span').innerText(), { same: '一致', different: '已变化', unavailable: '不可用', unknown: '无法核对' }[state]);
				}
				if (state !== 'same' && state !== 'ready') {
					selectors.push('.studio-start-notice strong', '.studio-start-notice small');
					assert.equal(await dialog.locator('.studio-start-notice').getAttribute('data-kind'), state === 'different' ? 'changed' : 'incomplete');
					assert.match(text, state === 'different' ? /全局规则文件与当时的版本不同/ : /无法核对全局规则/);
				}
			}
			await check('personal-' + (mixed ? mixed + '-' : '') + state + '-' + theme + '-' + width, dialog, selectors);
			await page.keyboard.press('Escape');
			assert.equal(await dialog.isVisible(), false);
			await dialog.evaluate(el => el.remove());
		}
	}
}

async function checkRuleInteraction(page, check) {
	await page.setViewportSize({ width: 600, height: 440 });
	const state = await openReview(page);
	const dialog = page.locator('.studio-start-review');
	const row = dialog.locator('[data-part="local-rules"]');
	const inspect = dialog.locator('.studio-start-inspect');
	const refresh = dialog.locator('.studio-start-refresh');
	const expectRow = async expected => {
		await dialog.locator('[data-part="local-rules"][data-state="' + expected + '"]').waitFor({ timeout: 3000 });
		assert.equal(await row.locator('small').innerText(), '.ai-studio/rules · 本轮 1 份');
		assert.equal(await inspect.isVisible(), expected === 'same');
		assert.doesNotMatch(await dialog.innerText(), /PRIVATE|file:\/\/|[0-9a-f]{16,}/);
	};
	await expectRow('same');
	await inspect.press('Enter');
	await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
	await check('rules-expanded', dialog, ['.studio-start-contents dt', '.studio-start-contents small'], true);
	const stale = dialog.locator('[data-kind="stale"]');
	const steps = [['change', 'different'], ['remove', 'unavailable'], ['restore', 'same']];
	for (const [action, expected] of steps) {
		const before = await state.evaluate(s => s.requests());
		await state.evaluate((s, action) => s[action](), action);
		await stale.waitFor({ timeout: 3000 });
		assert.equal(await row.count(), 0);
		assert.equal(await inspect.isVisible(), false);
		assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
		assert.ok(await refresh.evaluate(node => node.matches(':focus')));
		assert.equal(await state.evaluate(s => s.requests()), before);
		await refresh.press('Space');
		await expectRow(expected);
	}
	// A transplanted receipt cannot trigger even the initial Git read.
	await state.evaluate(s => s.switchScope(true));
	await refresh.press('Enter');
	await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
	assert.equal(await state.evaluate(s => s.requests()), 5);
	await state.evaluate(s => s.switchScope(false));
	await refresh.press('Enter');
	await expectRow('same');
	const requests = await state.evaluate(s => s.requests());
	assert.equal(requests, 6);
	// Simulate a late, otherwise valid read completing after revocation.
	await state.evaluate(s => s.delayRead());
	await inspect.press('Enter');
	await page.waitForFunction(s => s.waiting(), state, { timeout: 3000 });
	await state.evaluate(s => s.deny());
	await stale.waitFor({ timeout: 3000 });
	assert.equal(await row.count(), 0);
	assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
	await refresh.press('Enter');
	assert.match(await stale.innerText(), /没有读取项目文件的权限/);
	assert.equal(await state.evaluate(s => s.requests()), requests);
	await check('rules-denied', dialog, ['.studio-start-notice strong', 'footer']);
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached', timeout: 3000 });
	assert.equal(await state.evaluate(s => s.finish()), true);
	await state.dispose();
	return {
		source: 'in-memory', simulatedGitRequests: requests,
		steps: ['same', 'expanded', 'stale', 'different', 'unavailable', 'same', 'mismatched scope', 'same', 'revoked during read', 'dismissed'],
	};
}

async function checkEmptyRuleInteraction(page, check) {
	await page.setViewportSize({ width: 600, height: 440 });
	const state = await openReview(page, { initiallyEmpty: true });
	const dialog = page.locator('.studio-start-review');
	const inspect = dialog.locator('.studio-start-inspect');
	const refresh = dialog.locator('.studio-start-refresh');
	const row = dialog.locator('[data-part="local-rules"]');
	const quiet = async () => {
		await inspect.waitFor({ timeout: 3000 });
		assert.equal(await row.count(), 0);
		assert.equal(await dialog.locator('.studio-start-automatic').count(), 0);
		assert.doesNotMatch(await dialog.innerText(), /本地规则|\.ai-studio/);
	};
	await quiet();
	await inspect.press('Enter');
	await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
	for (const action of ['restore', 'remove']) {
		const requests = await state.evaluate(s => s.requests());
		await state.evaluate((s, action) => s[action](), action);
		await dialog.locator('[data-kind="stale"]').waitFor({ timeout: 3000 });
		assert.equal(await inspect.isVisible(), false);
		assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
		assert.ok(await refresh.evaluate(node => node.matches(':focus')));
		assert.equal(await state.evaluate(s => s.requests()), requests);
		await refresh.press('Space');
		if (action === 'restore') {
			await dialog.locator('[data-part="local-rules"][data-state="different"]').waitFor({ timeout: 3000 });
			assert.equal(await inspect.isVisible(), false);
			assert.match(await dialog.innerText(), /本轮未使用本地规则，项目中已新增规则文件/);
			assert.doesNotMatch(await dialog.innerText(), /PRIVATE|file:\/\/|[0-9a-f]{16,}/);
			await check('empty-first-rule', dialog, ['.studio-start-notice strong', 'footer']);
		} else {
			await quiet();
		}
	}
	await state.evaluate(s => s.failListing(true));
	await refresh.press('Enter');
	await dialog.locator('[data-part="local-rules"][data-state="unavailable"]').waitFor({ timeout: 3000 });
	assert.equal(await inspect.isVisible(), false);
	assert.match(await dialog.innerText(), /无法确认项目是否新增了本地规则/);
	await state.evaluate(s => s.failListing(false));
	await refresh.press('Enter');
	await quiet();
	const requests = await state.evaluate(s => s.requests());
	await state.evaluate(s => s.switchScope(true));
	await refresh.press('Enter');
	await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
	assert.equal(await state.evaluate(s => s.requests()), requests);
	assert.equal(await state.evaluate(s => s.reads()), 0);
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached', timeout: 3000 });
	assert.equal(await state.evaluate(s => s.finish()), true);
	await state.dispose();
	return {
		source: 'in-memory', simulatedGitRequests: requests, contentReads: 0,
		steps: ['absent', 'expanded', 'stale', 'first rule', 'stale', 'empty', 'unavailable', 'empty', 'mismatched scope', 'dismissed'],
	};
}

async function checkDirectoryRuleInteraction(page, check) {
	const steps = [];
	for (const [width, height, theme, directory] of [[900, 650, 'vs', 'legacy'], [600, 440, 'vs-dark', 'empty'], [300, 280, 'hc-black', 'legacy']]) {
		await page.setViewportSize({ width, height });
		const state = await openReview(page, { initiallyEmpty: true, primary: 'legacy', directory });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		const dialog = page.locator('.studio-start-review');
		const inspect = dialog.locator('.studio-start-inspect');
		const refresh = dialog.locator('.studio-start-refresh');
		await inspect.waitFor({ timeout: 3000 }).catch(async error => {
			console.error('Directory review', width, directory, await dialog.innerText());
			throw error;
		});
		await inspect.press('Enter');
		await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
		for (const added of [true, false]) {
			await state.evaluate((s, value) => s.directoryRules(value), added);
			await dialog.locator('[data-kind="stale"]').waitFor({ timeout: 3000 });
			assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
			assert.ok(await refresh.evaluate(node => node.matches(':focus')));
			await refresh.press('Space');
			if (added) {
				const row = dialog.locator('[data-part="root-rule"][data-state="different"]');
				await row.waitFor({ timeout: 3000 });
				assert.equal(await inspect.isVisible(), false);
				assert.ok((await row.innerText()).includes('src/分页/AGENT.md'));
				assert.doesNotMatch(await dialog.innerHTML(), /项目根目录下的|已新增 AGENT\.md|PRIVATE|file:\/\/|[0-9a-f]{16,}/);
				await check('directory-rules-' + width, dialog, ['.studio-start-notice strong', 'footer'], width === 300);
			} else {
				await inspect.waitFor({ timeout: 3000 });
				assert.equal(await dialog.locator('[data-part="root-rule"]').count(), 0);
			}
			assert.equal(await state.evaluate(s => s.reads()), 0);
		}
		steps.push({ width, directory, restored: true, reads: await state.evaluate(s => s.reads()) });
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached', timeout: 3000 });
		assert.equal(await state.evaluate(s => s.finish()), true);
		await state.dispose();
	}
	return steps;
}

async function checkRootRuleInteraction(page, check) {
	const steps = [];
	for (const [width, height, theme, initial, update, undo] of [
		[600, 440, 'vs-dark', 'legacy', 'restore', 'remove'],
		[375, 610, 'vs', 'file', 'change', 'restore'],
		[300, 280, 'hc-black', 'blank', 'remove', 'blank'],
		[900, 650, 'vs-dark', 'blank', 'restore', 'blank'],
		[1250, 800, 'hc-light', 'file', 'remove', 'restore'],
	]) {
		await page.setViewportSize({ width, height });
		const state = await openReview(page, { initiallyEmpty: true, primary: initial });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		const dialog = page.locator('.studio-start-review');
		const inspect = dialog.locator('.studio-start-inspect');
		const refresh = dialog.locator('.studio-start-refresh');
		const row = dialog.locator('[data-part="root-rule"]');
		await inspect.waitFor({ timeout: 3000 });
		if (initial === 'legacy') { assert.equal(await row.count(), 0); }
		else {
			assert.equal(await row.getAttribute('data-state'), 'same');
			assert.match(await row.innerText(), initial === 'blank' ? /为空/ : /当时发送/);
		}
		await inspect.press('Enter');
		await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
		for (const action of [update, undo]) {
			const reads = await state.evaluate(s => s.reads());
			const requests = await state.evaluate(s => s.requests());
			await state.evaluate((s, key) => s[key](), action);
			await dialog.locator('[data-kind="stale"]').waitFor({ timeout: 3000 });
			assert.equal(await inspect.isVisible(), false);
			assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
			assert.equal(await state.evaluate(s => s.requests()), requests);
			assert.ok(await refresh.evaluate(node => node.matches(':focus')));
			await refresh.press('Space');
			if (action === update) {
				await dialog.locator('[data-part="root-rule"][data-state="different"]').waitFor({ timeout: 3000 });
				assert.equal(await inspect.isVisible(), false);
				assert.match(await dialog.innerText(), initial === 'legacy' ? /已新增 AGENT.md/ : /AGENT.md 已更改或移除/);
				assert.doesNotMatch(await dialog.innerHTML(), /PRIVATE|file:\/\/|[0-9a-f]{16,}/);
				await check('root-rules-' + width, dialog, ['.studio-start-notice strong', 'footer'], width === 300);
				if (width === 300) {
					await page.keyboard.press('End');
					await page.waitForFunction(() => {
						const dialog = document.querySelector('.studio-start-review');
						return dialog.scrollTop > 0 && dialog.querySelector('footer').getBoundingClientRect().bottom <= dialog.getBoundingClientRect().bottom + 1
							&& dialog.querySelector('header').getBoundingClientRect().top >= 0;
					}, null, { timeout: 2000 });
				}
			} else { await inspect.waitFor({ timeout: 3000 }); }
			if (initial !== 'file') { assert.equal(await state.evaluate(s => s.reads()), reads); }
		}
		const silentRead = initial === 'file' ? width === 375 ? 1 : 2 : undefined;
		if (silentRead) {
			const requests = await state.evaluate(s => s.requests());
			await state.evaluate((s, offset) => s.changeRuleOnRead(offset), silentRead);
			await inspect.press('Enter');
			await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
			assert.match(await dialog.innerText(), /项目规则文件或读取权限已变化/);
			assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
			assert.equal(await inspect.isVisible(), false);
			assert.ok(await refresh.evaluate(node => node.matches(':focus')));
			assert.equal(await state.evaluate(s => s.requests()), requests + silentRead - 1);
			await refresh.press('Space');
			await inspect.waitFor({ timeout: 3000 });
		}
		const additional = width === 600 ? 'AISTUDIO.md、AGENTS.md' : width <= 375 ? 'AISTUDIO.md' : undefined;
		if (additional) {
			for (const add of [true, false]) {
				await state.evaluate((s, value) => s.additionalRules(value), add);
				await dialog.locator('[data-kind="stale"]').waitFor({ timeout: 3000 });
				assert.ok(await refresh.evaluate(node => node.matches(':focus')));
				await refresh.press('Enter');
				if (add) {
					await dialog.locator('[data-part="root-rule"][data-state="different"]').waitFor({ timeout: 3000 });
					assert.equal(await inspect.isVisible(), false);
					assert.ok((await row.innerText()).includes(additional));
					assert.ok((await dialog.innerText()).includes(additional + ' 文件状态已变化'));
					assert.doesNotMatch(await dialog.innerHTML(), /AGENT\.md 已更改|已新增 AGENT\.md|PRIVATE|file:\/\/|[0-9a-f]{16,}/);
					await check('additional-rules-' + width, dialog, ['.studio-start-notice strong', 'footer'], width === 300);
				} else {
					await inspect.waitFor({ timeout: 3000 });
					if (initial === 'legacy') { assert.equal(await row.count(), 0); }
					else { assert.equal(await row.getAttribute('data-state'), 'same'); }
				}
				assert.equal(await state.evaluate(s => s.additionalReads()), 0);
			}
		}
		steps.push({ width, initial, update, changed: true, restored: true, silentRead, metadataOnly: initial !== 'file', additional });
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached', timeout: 3000 });
		assert.equal(await state.evaluate(s => s.finish()), true);
		await state.dispose();
	}
	return steps;
}

async function checkSessionRuleInteraction(page, check) {
	const steps = [];
	for (const [width, height, theme, text] of [[600, 440, 'vs-dark', '- PRIVATE_SESSION_RULE\n'], [375, 610, 'vs', '']]) {
		await page.setViewportSize({ width, height });
		const state = await openReview(page, { initiallyEmpty: true, sessionRules: text });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		const dialog = page.locator('.studio-start-review');
		const inspect = dialog.locator('.studio-start-inspect');
		const refresh = dialog.locator('.studio-start-refresh');
		const row = dialog.locator('[data-part="session-rule"]');
		await inspect.waitFor({ timeout: 3000 });
		if (text) {
			assert.equal(await row.getAttribute('data-state'), 'same');
			assert.match(await row.innerText(), /当时发送/);
		} else { assert.equal(await row.count(), 0); }
		await inspect.press('Enter');
		await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
		for (const value of [text ? '' : '- PRIVATE_ADDED\n', text]) {
			const requests = await state.evaluate(s => s.requests());
			await state.evaluate((s, value) => s.updateSessionRule(value), value);
			await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
			assert.match(await dialog.innerText(), /会话规则已变化/);
			assert.equal(await inspect.isVisible(), false);
			assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
			assert.equal(await state.evaluate(s => s.requests()), requests);
			await refresh.press('Space');
			if (value !== text) {
				await dialog.locator('[data-part="session-rule"][data-state="different"]').waitFor({ timeout: 3000 });
				assert.equal(await inspect.isVisible(), false);
				assert.match(await dialog.innerText(), /当前会话的规则与当时不同/);
				assert.doesNotMatch(await dialog.innerHTML(), /PRIVATE|file:\/\/|[0-9a-f]{16,}/);
				await check('session-rules-' + width, dialog, ['.studio-start-notice strong', 'footer']);
			} else { await inspect.waitFor({ timeout: 3000 }); }
		}
		steps.push({ width, initiallyEmpty: !text, changed: true, restored: true });
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached', timeout: 3000 });
		assert.equal(await state.evaluate(s => s.finish()), true);
		await state.dispose();
	}
	return steps;
}

async function checkSkillInteraction(page, check) {
	const dialog = page.locator('.studio-start-review');
	const steps = [];
	for (const [width, height, theme] of [
		[600, 440, 'vs-dark'], [600, 440, 'vs'], [375, 610, 'vs'], [300, 220, 'vs-dark'],
		[1250, 800, 'hc-black'], [1250, 800, 'vs'], [1250, 800, 'vs-dark'],
	]) {
		const label = width + '-' + theme;
		await page.setViewportSize({ width, height });
		const state = await openReview(page, { initiallyEmpty: true, settings: false, withModel: 'skills' });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		const row = dialog.locator('[data-part="project-skills"]');
		const compare = row.getByRole('button', { name: '核对项目技能' });
		const refresh = dialog.locator('.studio-start-refresh');
		const inspect = dialog.locator('.studio-start-inspect');
		const reads = () => state.evaluate(s => s.reads());
		const wait = async status => {
			await dialog.locator('[data-part="project-skills"][data-state="' + status + '"]').waitFor({ timeout: 3000 });
			assert.equal(await row.locator('small').innerText(), '手动选择 1 份');
			assert.equal(await inspect.isVisible(), status === 'same');
			assert.doesNotMatch(await dialog.innerHTML(), /PRIVATE|SKILL\.md|Review notes|\.agents|[0-9a-f]{16,}/i);
		};
		const test = async (action, status, count, screenshot = true) => {
			await wait('ready');
			const before = await reads();
			await compare.press('Enter');
			await wait(status);
			assert.equal(await reads() - before, count);
			assert.equal(await row.evaluate(node => node === document.activeElement), true);
			assert.equal(await row.evaluate(node => {
				const viewport = node.closest('dialog');
				const box = node.getBoundingClientRect();
				return box.top >= viewport.querySelector('header').getBoundingClientRect().bottom + 4
					&& box.bottom + 6 <= viewport.getBoundingClientRect().bottom;
			}), true, 'Focused skill result should clear the sticky header and dialog edge ' + label + ' / ' + action);
			assert.match(await row.getAttribute('aria-label'), /^项目技能 手动选择 1 份 /);
			if (screenshot) {
				await check('skills-review-' + action + '-' + label, dialog, ['[data-part="project-skills"] small', '[data-part="project-skills"] span', 'footer'], width === 300);
			}
			steps.push({ width, theme, action, status, reads: count });
		};
		const reload = async () => {
			const before = await reads();
			await refresh.press('Enter');
			await wait('ready');
			assert.equal(await reads(), before);
		};
		await wait('ready');
		assert.equal(await reads(), 0);
		assert.equal(await dialog.locator('h3.studio-start-automatic').count(), 0);
		if (width === 300) { await compare.scrollIntoViewIfNeeded(); }
		await check('skills-review-ready-' + label, dialog, ['[data-part="project-skills"] small', '.studio-start-check-skills', 'footer'], width === 300);
		assert.equal(await compare.evaluate(node => {
			const box = node.getBoundingClientRect();
			return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
		}), true, 'Skill check must be reachable ' + label);
		await test('same', 'same', 1);
		await state.evaluate(s => s.toggleSkill(false));
		await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
		assert.equal(await reads(), 1);
		await reload();
		await test('disabled', 'unavailable', 0);
		await state.evaluate(s => s.toggleSkill(true));
		await state.evaluate(s => s.changeSkill('change'));
		await reload();
		await test('changed', 'different', 1);
		assert.match(await dialog.locator('[data-kind="changed"]').innerText(), /手动选择的项目技能/);
		await state.evaluate(s => s.changeSkill('remove'));
		await reload();
		await test('removed', 'unavailable', 0, false);
		await state.evaluate(s => s.changeSkill('restore'));
		await reload();
		await test('restored', 'same', 1, false);
		const before = await state.evaluate(s => [s.reads(), s.requests()]);
		await state.evaluate(s => s.replaceSkillAttachment());
		await inspect.press('Enter');
		await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
		assert.deepEqual(await state.evaluate(s => [s.reads(), s.requests()]), before);
		await reload();
		await test('replaced', 'unavailable', 0, false);
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached', timeout: 3000 });
		assert.equal(await state.evaluate(s => s.finish()), true);
		await state.dispose();
	}
	return steps;
}

async function checkTeamInteraction(page, check) {
	const dialog = page.locator('.studio-start-review');
	const steps = [];
	for (const [width, height, theme] of [[600, 440, 'vs-dark'], [375, 610, 'vs'], [1250, 800, 'hc-black']]) {
		await page.setViewportSize({ width, height });
		const state = await openReview(page, { settings: false, withModel: 'team' });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		const row = dialog.locator('[data-part="team-connections"]');
		const tools = dialog.locator('[data-part="team-tools"]');
		const stale = dialog.locator('[data-kind="source"]');
		const refresh = dialog.locator('.studio-start-refresh');
		const inspect = dialog.locator('.studio-start-inspect');
		const expect = async (kind, label) => {
			await dialog.locator('[data-part="team-connections"][data-state="' + kind + '"]').waitFor({ timeout: 3000 });
			assert.equal(await row.locator('small').innerText(), label);
			assert.equal(await dialog.locator('[data-part="model-input"]').getAttribute('data-state'), 'same');
			assert.equal(await tools.getAttribute('data-state'), label === '未匹配原连接' ? 'unknown' : 'same');
			assert.match(await dialog.locator('[data-part="team-requests"]').innerText(), /2 个成员任务，2 个子代理.*已提交项目规则 4 次、共同规则 4 次/);
			assert.doesNotMatch(await dialog.innerHTML(), /PRIVATE|openai|anthropic|https?:\/\/|[0-9a-f]{16,}/i);
		};
		const scope = '可选连接与窗口';
		const selectors = ['[data-part="team-connections"] small', '[data-part="team-connections"] > span', '[data-part="team-requests"]',
			'[data-part="team-tools"] small', '[data-part="team-tools"] > span', 'footer'];
		await expect('same', scope);
		await check('team-review-initial-' + width, dialog, selectors);
		for (const [action, label] of [
			['write', '工具定义或规则'], ['sandbox', '工具与命令设置'], ['reset', '含命令设置'], ['approval', '命令审批或沙箱'], ['reset', '含命令设置'],
		]) {
			const before = await state.evaluate(s => s.requests());
			const silent = action === 'approval';
			await state.evaluate((s, args) => s.updatePolicy(...args), [action, silent]);
			if (silent) { await inspect.press('Enter'); }
			await stale.waitFor({ timeout: 3000 });
			assert.equal(await tools.count(), 0);
			assert.equal(await state.evaluate(s => s.requests()), before);
			await refresh.press('Enter');
			await tools.waitFor({ timeout: 3000 });
			const status = action === 'reset' ? 'same' : 'different';
			assert.equal(await tools.getAttribute('data-state'), status);
			assert.equal(await tools.locator('small').innerText(), label);
			assert.equal(await row.getAttribute('data-state'), 'same');
			assert.equal(await dialog.locator('[data-part="tool-policy"]').count(), 0);
			if (status === 'different') {
				assert.match(await dialog.locator('[data-kind="changed"] strong').innerText(), /成员/);
				await check('team-tool-' + action + '-' + width, dialog, selectors);
			}
			steps.push({ width, action: 'team tool ' + action, status });
		}
		for (const [action, status, label] of [
			['restrict', 'different', '未匹配原连接'], ['allow', 'same', scope],
			['window', 'different', '上下文窗口'], ['missing', 'different', '未匹配原连接'], ['extra', 'same', scope],
		]) {
			const before = await state.evaluate(s => s.requests());
			await state.evaluate((s, value) => s.changeTeam(value), action);
			await stale.waitFor({ timeout: 3000 });
			assert.equal(await row.count(), 0);
			assert.equal(await state.evaluate(s => s.requests()), before);
			await refresh.press('Enter');
			await expect(status, label);
			if (status === 'different') {
				assert.equal(await dialog.locator('[data-kind="changed"] strong').count(), 1);
				await check('team-review-' + action + '-' + width, dialog, selectors);
			}
			steps.push({ width, action, status });
		}
		const before = await state.evaluate(s => s.requests());
		await state.evaluate(s => s.changeTeam('restrict', true));
		await inspect.press('Enter');
		await stale.waitFor({ timeout: 3000 });
		assert.equal(await state.evaluate(s => s.requests()), before);
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached', timeout: 3000 });
		assert.equal(await state.evaluate(s => s.finish()), true);
		await state.dispose();

		const direct = await openReview(page, { withModel: 'members' });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		await dialog.locator('[data-part="team-connections"][data-state="same"]').waitFor({ timeout: 3000 });
		assert.equal(await dialog.locator('[data-part="model-input"]').count(), 0);
		assert.match(await dialog.locator('[data-part="team-requests"]').innerText(), /2 个成员任务，2 个子代理.*已提交项目规则 4 次、共同规则 4 次/);
		await check('team-review-direct-' + width, dialog, selectors);
		assert.equal(await tools.getAttribute('data-state'), 'same');
		assert.equal(await tools.locator('small').innerText(), '工具定义与规则');
		await direct.evaluate(s => s.updatePolicy('approval'));
		assert.equal(await tools.getAttribute('data-state'), 'same');
		steps.push({ width, action: 'members only', status: 'same' });
		const reads = await direct.evaluate(s => s.requests());
		await direct.evaluate(s => s.omitMemberTools());
		await inspect.press('Enter');
		await stale.waitFor({ timeout: 3000 });
		assert.equal(await direct.evaluate(s => s.requests()), reads);
		await refresh.press('Enter');
		await tools.waitFor({ timeout: 3000 });
		assert.equal(await tools.getAttribute('data-state'), 'unknown');
		assert.equal(await row.getAttribute('data-state'), 'same');
		assert.match(await dialog.locator('[data-part="team-requests"]').innerText(), /无法核对全部成员/);
		await check('team-tool-unknown-' + width, dialog, selectors);
		steps.push({ width, action: 'missing team tools', status: 'unknown' });
		const reloaded = await direct.evaluate(s => s.requests());
		await direct.evaluate(s => s.partialTeamHistory());
		await inspect.press('Enter');
		await stale.waitFor({ timeout: 3000 });
		assert.equal(await row.count(), 0);
		assert.equal(await direct.evaluate(s => s.requests()), reloaded);
		const groups = await direct.evaluate(s => s.groupReads());
		await refresh.press('Enter');
		await dialog.locator('[data-part="team-connections"][data-state="unknown"]').waitFor({ timeout: 3000 });
		assert.equal(await direct.evaluate(s => s.groupReads()), groups);
		assert.equal(await dialog.locator('[data-part="model-input"]').count(), 0);
		assert.match(await dialog.locator('[data-part="team-requests"]').innerText(), /4 次请求的规则未完全核验/);
		assert.doesNotMatch(await dialog.innerHTML(), /PRIVATE|openai|anthropic|https?:\/\/|[0-9a-f]{16,}|已核对 0 次/i);
		await check('team-review-partial-' + width, dialog, selectors);
		steps.push({ width, action: 'partial evidence', status: 'unknown' });
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached', timeout: 3000 });
		assert.equal(await direct.evaluate(s => s.finish()), true);
		await direct.dispose();
	}
	return steps;
}

async function checkModelInteraction(page, check) {
	await page.setViewportSize({ width: 600, height: 440 });
	const results = [];
	const dialog = page.locator('.studio-start-review');
	const inspect = dialog.locator('.studio-start-inspect');
	const refresh = dialog.locator('.studio-start-refresh');
	const row = dialog.locator('[data-part="model-input"]');
	const stale = dialog.locator('[data-kind="source"]');
	for (const project of [false, true]) {
		const state = await openReview(page, { initiallyEmpty: true, settings: project, withModel: true });
		const reads = () => state.evaluate(s => [s.requests(), s.configReads(), s.reads()]);
		const expect = async (expected, detail) => {
			await dialog.locator('[data-part="model-input"][data-state="' + expected + '"]').waitFor({ timeout: 3000 });
			if (detail) { assert.equal(await row.locator('small').innerText(), detail); }
			assert.doesNotMatch(await dialog.innerHTML(), /PRIVATE|openai|https?:\/\/|[0-9a-f]{16,}/i);
			assert.equal(await inspect.isVisible(), expected !== 'unknown');
		};
		await expect('same', '与原请求');
		await inspect.press('Enter');
		await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
		const steps = project
			? [['fallback', 'different', '模型或连接'], ['project', 'same'], ['disconnect', 'unavailable'], ['reconnect', 'same']]
			: [['tokens', 'different', '生成参数'], ['model', 'different', '模型或连接'], ['path', 'different', '模型或连接'],
				['both', 'different', '模型或连接及生成参数'], ['query', 'unavailable'], ['reset', 'same']];
		for (const [action, expected, detail] of steps) {
			const before = await reads();
			await state.evaluate((s, action) => s.updateModel(action), action);
			await stale.waitFor({ timeout: 3000 });
			assert.match(await stale.innerText(), /模型设置或连接已更新/);
			assert.equal(await row.count(), 0);
			assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
			assert.ok(await refresh.evaluate(el => el.matches(':focus')));
			assert.deepEqual(await reads(), before);
			await refresh.press('Space');
			await expect(expected, detail);
			if (action === 'tokens' || action === 'fallback') {
				await check('model-action-' + action, dialog, ['.studio-start-notice strong', '[data-part="model-input"] small', 'footer']);
				await inspect.press('Enter');
				await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
			}
		}
		// A service without change notifications cannot leave a stale result
		// attached to a new comparison.
		const before = await reads();
		await state.evaluate((s, action) => s.updateModel(action, true), project ? 'fallback' : 'tokens');
		await inspect.press('Enter');
		await stale.waitFor({ timeout: 3000 });
		assert.deepEqual(await reads(), before);
		await state.evaluate((s, action) => s.updateModel(action, true), project ? 'project' : 'reset');
		await refresh.press('Enter');
		await expect('same');
		if (project) {
			const count = await state.evaluate(s => s.groupReads());
			await state.evaluate(s => s.writeConfig('change'));
			await dialog.locator('[data-kind="stale"]').waitFor({ timeout: 3000 });
			await refresh.press('Enter');
			await expect('unknown');
			assert.match(await dialog.locator('.studio-start-notice').innerText(), /配置已修改/);
			assert.equal(await state.evaluate(s => s.groupReads()), count);
		}
		const [git, config, rules] = await reads();
		assert.equal(rules, 0);
		if (!project) { assert.equal(config, 0); }
		results.push({ project, steps, git, config, rules });
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached', timeout: 3000 });
		assert.equal(await state.evaluate(s => s.finish()), true);
		await state.dispose();
	}
	return { source: 'in-memory', results };
}

async function checkSettingsInteraction(page, check) {
	await page.setViewportSize({ width: 600, height: 440 });
	const dialog = page.locator('.studio-start-review');
	const refresh = dialog.locator('.studio-start-refresh');
	const inspect = dialog.locator('.studio-start-inspect');
	const row = dialog.locator('[data-part="project-settings"]');
	const stale = dialog.locator('[data-kind="stale"]');
	const stopped = dialog.locator('[data-kind="source"]');
	const finish = async state => {
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached', timeout: 3000 });
		assert.equal(await state.evaluate(s => s.finish()), true);
		await state.dispose();
	};
	const results = [];
	for (const present of [false, true]) {
		const state = await openReview(page, { settings: present });
		const counts = () => state.evaluate(s => ({ git: s.requests(), rules: s.reads(), config: s.configReads() }));
		const expect = async expected => {
			if (expected === 'same' && !present) {
				await inspect.waitFor({ timeout: 3000 });
				assert.equal(await row.count(), 0);
			} else {
				await dialog.locator('[data-part="project-settings"][data-state="' + expected + '"]').waitFor({ timeout: 3000 });
			}
			assert.equal(await inspect.isVisible(), expected === 'same');
			assert.doesNotMatch(await dialog.innerText(), /PRIVATE|file:\/\/|[0-9a-f]{16,}/);
			if (!present) { assert.equal((await counts()).config, 0); }
		};
		await expect('same');
		await inspect.press('Enter');
		await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
		const steps = present ? [['change', 'different'], ['invalid', 'unavailable'], ['remove', 'unavailable'], ['add', 'same']]
			: [['add', 'different'], ['remove', 'same']];
		for (const [action, expected] of steps) {
			const before = await counts();
			await state.evaluate((s, action) => s.writeConfig(action), action);
			await stale.waitFor({ timeout: 3000 });
			assert.equal(await row.count(), 0);
			assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
			assert.ok(await refresh.evaluate(node => node.matches(':focus')));
			assert.deepEqual(await counts(), before);
			await refresh.press('Space');
			await expect(expected);
			if (expected !== 'same') { assert.equal((await counts()).rules, before.rules); }
			if (expected === 'different') {
				await check(present ? 'settings-changed' : 'settings-first', dialog, ['.studio-start-notice strong', 'footer']);
			}
		}
		const before = await counts();
		await state.evaluate(s => s.switchScope(true));
		await refresh.press('Enter');
		await stopped.waitFor({ timeout: 3000 });
		assert.deepEqual(await counts(), before);
		if (present) {
			await state.evaluate(s => s.switchScope(false));
			for (const offset of [1, 2]) {
				await state.evaluate(s => s.changeOnRead(Infinity));
				await refresh.press('Enter');
				await expect('same');
				const initial = await counts();
				await state.evaluate((s, offset) => s.changeOnRead(offset), offset);
				await inspect.press('Enter');
				await stopped.waitFor({ timeout: 3000 });
				assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
				assert.equal((await counts()).git, initial.git + offset - 1);
				if (offset === 1) { assert.equal((await counts()).rules, initial.rules); }
			}
			await state.evaluate(s => { s.changeOnRead(Infinity); s.delayRead(); });
			const initial = await counts();
			await refresh.press('Enter');
			await page.waitForFunction(s => s.waiting(), state, { timeout: 3000 });
			await state.evaluate(s => s.deny());
			await stale.waitFor({ timeout: 3000 });
			assert.equal((await counts()).rules, initial.rules);
			assert.equal(await row.count(), 0);
			assert.equal(await inspect.isVisible(), false);
		}
		results.push({ present, steps, ...await counts() });
		await finish(state);
	}
	const personal = await openReview(page, { initiallyEmpty: true, personal: true, settings: true });
	await dialog.locator('.studio-start-check-memory').waitFor({ timeout: 3000 });
	await personal.evaluate(s => s.writeConfig('invalid'));
	await stale.waitFor({ timeout: 3000 });
	await refresh.press('Space');
	await dialog.locator('[data-part="project-settings"][data-state="unavailable"]').waitFor({ timeout: 3000 });
	assert.match(await dialog.locator('.studio-start-notice strong').innerText(), /无法核对原来的项目配置文件/);
	assert.equal(await dialog.locator('.studio-start-check-memory, .studio-start-check-personal-rule, [data-part="local-rules"]').count(), 0);
	await personal.evaluate(s => s.writeConfig('add'));
	await stale.waitFor({ timeout: 3000 });
	await refresh.press('Space');
	for (const action of ['memory', 'personal-rule']) {
		const button = dialog.locator('.studio-start-check-' + action);
		await button.waitFor({ timeout: 3000 });
		await personal.evaluate(s => s.changeOnRead(1));
		await button.press('Enter');
		await stopped.waitFor({ timeout: 3000 });
		assert.deepEqual(await personal.evaluate(s => [s.reads(), s.memoryReads()]), [0, 0]);
		if (action === 'memory') {
			await personal.evaluate(s => s.changeOnRead(Infinity));
			await refresh.press('Space');
		}
	}
	await finish(personal);
	return { source: 'in-memory', results, blockedPersonalReads: ['memory', 'personal-rule'] };
}

async function checkEmptyGlobalInteraction(page, check) {
	const steps = [];
	for (const [width, height, theme, initial] of [
		[1250, 800, 'vs', 'missing'], [600, 440, 'vs-dark', 'blank'],
		[375, 610, 'vs-dark', 'missing'], [300, 280, 'hc-black', 'blank'],
	]) {
		await page.setViewportSize({ width, height });
		const state = await openReview(page, { initiallyEmpty: true, personal: initial });
		await page.evaluate(theme => { document.querySelector('main').className = 'monaco-workbench ' + theme; }, theme);
		const dialog = page.locator('.studio-start-review');
		const button = dialog.locator('.studio-start-check-personal-rule');
		const refresh = dialog.locator('.studio-start-refresh');
		const inspect = dialog.locator('.studio-start-inspect');
		const memory = dialog.locator('.studio-start-check-memory');
		const row = dialog.locator('[data-part="personal-rule"]');
		const checks = () => state.evaluate(s => s.presenceChecks());
		const expect = async status => {
			await dialog.locator('[data-part="personal-rule"][data-state="' + status + '"]').waitFor({ timeout: 3000 });
			assert.match(await row.innerText(), /当时未发送/);
			assert.doesNotMatch(await dialog.innerHTML(), /PRIVATE|file:\/\/|CLAUDE|[0-9a-f]{16,}/i);
			assert.equal(await state.evaluate(s => s.reads()), 0);
			if (status === 'ready') {
				assert.equal(await button.innerText(), '核对文件状态');
				assert.match(await button.getAttribute('title'), /不读取规则正文/);
			} else {
				assert.ok(await row.evaluate(node => node.matches(':focus')));
			}
		};
		const refreshOnly = async () => {
			const before = await checks();
			await refresh.press('Space');
			await expect('ready');
			assert.equal(await checks(), before);
		};
		await expect('ready');
		assert.equal(await checks(), 0);
		// A missing global rule must not impose an extra step on reading a
		// project's own Git details or implicitly opt in to a personal check.
		await inspect.press('Enter');
		await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
		assert.equal(await checks(), 0);
		await refreshOnly();
		if (initial === 'blank') {
			await memory.press('Enter');
			await dialog.locator('[data-part="user-memory"][data-state="same"]').waitFor({ timeout: 3000 });
			assert.equal(await checks(), 0);
		}
		await check('global-status-ready-' + width, dialog, ['[data-part="personal-rule"] small', 'footer'], width === 300);
		await button.press('Enter');
		await expect('same');
		assert.ok(await checks() > 0);
		await inspect.press('Enter');
		await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
		assert.equal(await state.evaluate(s => s.reads()), 0);
		await state.evaluate(s => s.restore());
		await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
		assert.ok(await refresh.evaluate(node => node.matches(':focus')));
		assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
		await refreshOnly();
		await button.press('Space');
		await expect('different');
		assert.equal(await inspect.isVisible(), false);
		assert.match(await dialog.innerText(), /全局规则文件状态已变化/);
		await check('global-status-changed-' + width, dialog, ['.studio-start-notice strong', 'footer'], width === 300);
		steps.push({ width, initial, metadataOnly: true, changed: true, reads: await state.evaluate(s => s.reads()) });
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached', timeout: 3000 });
		assert.equal(await state.evaluate(s => s.finish()), true);
		await state.dispose();
	}
	return steps;
}

async function checkPersonalRuleInteraction(page, check) {
	await page.setViewportSize({ width: 600, height: 440 });
	const state = await openReview(page, { initiallyEmpty: true, personal: true });
	const dialog = page.locator('.studio-start-review');
	const button = dialog.locator('.studio-start-check-personal-rule');
	const memory = dialog.locator('.studio-start-check-memory');
	const inspect = dialog.locator('.studio-start-inspect');
	const refresh = dialog.locator('.studio-start-refresh');
	const reads = () => state.evaluate(s => [s.reads(), s.memoryReads()]);
	const expect = async status => {
		const row = dialog.locator('[data-part="personal-rule"][data-state="' + status + '"]');
		await row.waitFor({ timeout: 3000 });
		assert.doesNotMatch(await dialog.innerText(), /PRIVATE|file:\/\/|CLAUDE|[0-9a-f]{16,}/i);
		assert.equal(await inspect.isVisible(), status === 'same');
		if (status !== 'ready') {
			assert.ok(await row.evaluate(el => el.matches(':focus')));
			assert.match(await row.getAttribute('aria-label'), /^全局规则 .*?(一致|已变化|不可用)$/);
		}
	};
	const recheck = async () => {
		const before = await reads();
		await refresh.press('Space');
		await expect('ready');
		assert.deepEqual(await reads(), before);
	};
	await expect('ready');
	assert.deepEqual(await reads(), [0, 0]);
	await check('personal-actions', dialog, ['[data-part="personal-rule"] small', 'footer']);
	await memory.press('Space');
	await dialog.locator('[data-part="user-memory"][data-state="same"]').waitFor({ timeout: 3000 });
	await expect('ready');
	assert.deepEqual(await reads(), [0, 1]);
	await button.press('Enter');
	await expect('same');
	assert.deepEqual(await reads(), [1, 1]);
	assert.equal(await dialog.locator('[data-part="user-memory"][data-state="same"]').count(), 1);
	await inspect.press('Enter');
	await dialog.locator('.studio-start-contents dl').waitFor({ timeout: 3000 });
	assert.deepEqual(await reads(), [3, 3]);
	await state.evaluate(s => s.change());
	await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
	assert.ok(await refresh.evaluate(el => el.matches(':focus')));
	assert.equal(await dialog.locator('.studio-start-contents').textContent(), '');
	await recheck();
	await button.press('Space');
	await expect('different');
	const checkmark = dialog.locator('.studio-start-question[data-state="same"] .codicon-check');
	assert.ok(await checkmark.isVisible());
	assert.ok(await checkmark.evaluate(icon => getComputedStyle(icon, '::before').content !== 'none' && icon.clientWidth > 0));
	await check('personal-file-changed', dialog, ['.studio-start-notice strong', 'footer']);
	await state.evaluate(s => s.remove());
	await recheck();
	await button.press('Enter');
	await expect('unavailable');
	assert.deepEqual(await reads(), [4, 3]);
	await state.evaluate(s => s.restore());
	await recheck();
	await state.evaluate(s => s.switchProfile(true));
	await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
	assert.equal(await button.isVisible(), false);
	assert.equal(await inspect.isVisible(), false);
	assert.deepEqual(await reads(), [4, 3]);
	await recheck();
	assert.equal(await dialog.locator('[data-part="root-rule"]').getAttribute('data-state'), 'unavailable');
	await button.press('Enter');
	await expect('unavailable');
	assert.deepEqual(await reads(), [4, 3]);
	await state.evaluate(s => s.switchProfile(false));
	await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
	await recheck();
	await button.press('Enter');
	await expect('same');
	assert.deepEqual(await reads(), [5, 3]);
	await state.evaluate(s => s.setDirty(true));
	await dialog.locator('[data-kind="source"]').waitFor({ timeout: 3000 });
	assert.equal(await inspect.isVisible(), false);
	await state.evaluate(s => s.setDirty(false));
	await recheck();
	await state.evaluate(s => s.delayRead());
	await button.press('Enter');
	await page.waitForFunction(s => s.waiting(), state, { timeout: 3000 });
	await state.evaluate(s => s.deny());
	await dialog.locator('[data-kind="stale"]').waitFor({ timeout: 3000 });
	assert.equal(await dialog.locator('[data-part="personal-rule"]').count(), 0);
	assert.equal(await inspect.isVisible(), false);
	assert.deepEqual(await reads(), [6, 3]);
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached', timeout: 3000 });
	assert.equal(await state.evaluate(s => s.finish()), true);
	await state.dispose();
	return {
		source: 'in-memory', automaticPersonalReads: 0, simulatedRuleReads: 6, simulatedSummaryReads: 3,
		steps: ['ready', 'memory only', 'same', 'expanded', 'stale', 'different', 'missing', 'profile mismatch', 'same', 'dirty', 'revoked during read', 'dismissed'],
	};
}

if (import.meta.main) {
	const shell = process.argv[2];
	assert.ok(shell && /^(?:headless_shell|chrome-headless-shell)(?:\.exe)?$/.test(path.basename(shell)), 'Pass the path to the headless-only Chromium shell');
	assert.ok(!process.env.PWDEBUG, 'Disable Playwright Inspector for background checks');
	const browser = await chromium.launch({ headless: true, executablePath: path.resolve(shell), args: ['--disable-gpu'] });
	try {
		const context = await browser.newContext({ offline: true });
		await context.route('**/*', route => route.abort());
		const page = await context.newPage();
		const events = [];
		page.on('crash', () => events.push('renderer crashed'));
		page.on('pageerror', error => events.push(error.message));
		page.on('framenavigated', frame => { if (frame === page.mainFrame()) { events.push('navigation ' + frame.url()); } });
		try {
			await checkReviewLayout(page);
		} catch (error) {
			console.error('Background renderer events:', events);
			throw error;
		}
	} finally {
		await browser.close();
	}
}
