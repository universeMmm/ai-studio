/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { workbenchFsPath } from './paths.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-callers-')));
const workspace = path.join(tmp, '调用示例');
const profile = path.join(tmp, 'profile');
const evidence = path.resolve('.build/ai-callers');
const report = {
	platform: process.platform, arch: process.arch, queries: [], checks: [], screenshots: [],
	fixture: 'Development Electron, bundled TypeScript extension, local tsconfig and eleven synthetic files. No mock providers.',
	pageErrors: 0, blockedRequests: 0, modelRequests: 0,
};
let app, page, driver, stage = 'setup';

const left = 'export function parse(v: string): string;\nexport function parse(v: number): number;\nexport function parse(v: string | number) { return v; }\n';
const corpus = {
	'left.ts': left,
	'right.ts': left,
	'direct.ts': `import {parse} from './left';\nexport function direct() {\n  const x = parse('a');\n  return parse(2);\n}`,
	'alias.ts': `import {parse as decode} from './left';\nexport function alias() {\n  const x = decode('a');\n  return decode(2);\n}`,
	'namespace.ts': `import * as lib from './left';\nexport function throughNamespace() {\n  return lib.parse('n');\n}`,
	'barrel.ts': `export {parse as convert} from './left';`,
	'forward.ts': `import {convert} from './barrel';\nexport function viaBarrel() {\n  return convert('r');\n}`,
	'other.ts': `import {parse} from './right';\nexport function otherPackage() {\n  return parse('z');\n}`,
	'shadow.ts': `import {parse} from './left';\nexport function shadow(parse: (x: string)=>string) {\n  return parse('s');\n}`,
	'unused.ts': `import {parse} from './left';\nexport const saved = parse;\n// parse('comment only')\nexport const text = 'parse(0)';`,
	'dynamic.ts': `import * as left from './left';\nimport * as right from './right';\nexport function dynamic(side: boolean) {\n  const provider = side ? left : right;\n  return provider.parse('runtime');\n}`,
};
const moved = '// moved\n' + corpus['alias.ts'].replaceAll('decode', 'readAlias');
const rows = [
	['direct', 'direct.ts:3:13'], ['direct', 'direct.ts:4:10'],
	['throughNamespace', 'namespace.ts:3:14'], ['viaBarrel', 'forward.ts:3:10'],
];
const original = [...rows, ['alias', 'alias.ts:3:13'], ['alias', 'alias.ts:4:10']];
const renamed = [['alias', 'renamed.ts:4:13'], ['alias', 'renamed.ts:5:10']];
const other = [['otherPackage', 'other.ts:3:10']];
const dynamic = ['dynamic', 'dynamic.ts:5:19'];
const command = 'aiStudio.showCallers';
const title = '调用方 · parse';
const picker = () => page.locator('.quick-input-widget:visible');

async function start() {
	await fs.mkdir(evidence, { recursive: true });
	await fs.mkdir(workspace);
	for (const [name, text] of Object.entries(corpus)) { await fs.writeFile(path.join(workspace, name), text); }
	await fs.writeFile(path.join(workspace, 'tsconfig.json'), JSON.stringify({
		compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'Bundler', target: 'ES2022', types: [], noEmit: true },
		typeAcquisition: { enable: false }, include: ['*.ts'],
	}));
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'workbench.enableExperiments': false,
		'js/ts.tsserver.automaticTypeAcquisition.enabled': false, 'js/ts.tsserver.web.typeAcquisition.enabled': false,
		'js/ts.updateImportsOnFileMove.enabled': 'never', 'git.enabled': false, 'ai.index.enabled': false,
		'window.autoDetectColorScheme': false, 'workbench.reduceMotion': 'on',
	}));
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'), [
		'--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server', '--disable-background-networking',
	]);
	page = await app.firstWindow();
	page.setDefaultTimeout(25000);
	page.on('pageerror', () => report.pageErrors++);
	await page.route(/^https?:/, route => {
		++report.blockedRequests;
		if (/\/(models|chat\/completions|messages|responses|embeddings)\b/.test(route.request().url())) { ++report.modelRequests; }
		return route.abort();
	});
	await page.locator('.studio-new-button:visible').waitFor({ timeout: 45000 });
	await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(win => win.isVisible()).setContentSize(1250, 850));
}

async function connect() {
	return page.evaluateHandle(async ({ root, command }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IWorkspaceContextService }, { IWorkspaceTrustManagementService },
			{ IExtensionService }, { ILanguageFeaturesService }, { CallHierarchyProviderRegistry }, { IEditorService },
			{ IQuickInputService }, { ICommandService }, { StudioCallGraph }, { joinPath, relativePath }] = await Promise.all([
			'workbench/common/contributions', 'platform/workspace/common/workspace', 'platform/workspace/common/workspaceTrust',
			'workbench/services/extensions/common/extensions', 'editor/common/services/languageFeatures', 'workbench/contrib/callHierarchy/common/callHierarchy',
			'workbench/services/editor/common/editorService', 'platform/quickinput/common/quickInput', 'platform/commands/common/commands',
			'workbench/contrib/aiChat/browser/studioCallGraph', 'base/common/resources',
		].map(name => import(base + name + '.js')));
		const service = WorkbenchContributionsRegistry.INSTANCE.instantiationService;
		return service.invokeFunction(accessor => {
			const folders = accessor.get(IWorkspaceContextService).getWorkspace().folders;
			if (folders.length !== 1 || folders[0].uri.fsPath !== root || !accessor.get(IWorkspaceTrustManagementService).isWorkspaceTrusted()) {
				throw new Error('Expected one trusted fixture project');
			}
			const folder = folders[0].uri;
			const extensions = accessor.get(IExtensionService);
			const features = accessor.get(ILanguageFeaturesService);
			const editors = accessor.get(IEditorService);
			const commands = accessor.get(ICommandService);
			const quick = accessor.get(IQuickInputService);
			const graph = service.createInstance(StudioCallGraph);
			const editor = () => editors.activeTextEditorControl;
			const site = ({ uri, range }) => relativePath(folder, uri) + ':' + range.startLineNumber + ':' + range.startColumn;
			const item = value => {
				if (value.root.toString() !== folder.toString() || value.languageId !== 'typescript') { throw new Error('Wrong symbol scope'); }
				return { name: value.name, id: value.id, at: site(value), reason: value.reason, end: value.range.endColumn };
			};
			let commandError, invalidations = 0;
			graph.onDidInvalidate(() => ++invalidations);
			return {
				async open(file, line, column) {
					await editors.openEditor({ resource: joinPath(folder, file), options: { pinned: true, selection: { startLineNumber: line, startColumn: column } } });
					editor().focus();
					return this.position();
				},
				position() {
					const model = editor()?.getModel?.();
					const pos = editor()?.getPosition?.();
					return model && pos && relativePath(folder, model.uri) + ':' + pos.lineNumber + ':' + pos.column;
				},
				selection() {
					const model = editor()?.getModel?.();
					const range = editor()?.getSelection?.();
					return model && range && { at: site({ uri: model.uri, range }), text: model.getValueInRange(range) };
				},
				async activate() {
					await extensions.whenInstalledExtensionsRegistered();
					const id = 'vscode.typescript-language-features';
					const extension = await extensions.getExtension(id);
					if (!extension?.isBuiltin) { throw new Error('Bundled TypeScript extension unavailable'); }
					await extensions.activateByEvent('onLanguage:typescript');
					return { id, version: extension.version, builtin: extension.isBuiltin };
				},
				ready() {
					const model = editor().getModel();
					return !!extensions.getExtensionsStatus()['vscode.typescript-language-features']?.activationTimes &&
						model.getLanguageId() === 'typescript' && CallHierarchyProviderRegistry.has(model) &&
						features.definitionProvider.has(model) && features.referenceProvider.has(model);
				},
				async query() {
					const result = await graph.query(editor().getModel(), editor().getPosition());
					return {
						status: result.status, truncated: result.truncated, target: result.target && item(result.target),
						calls: result.calls.map(item), unresolved: result.unresolved.map(item), references: result.references.map(site),
					};
				},
				show() {
					commandError = undefined;
					void commands.executeCommand(command).catch(error => { commandError = String(error); });
				},
				picker() {
					if (commandError) { throw new Error(commandError); }
					const input = quick.currentQuickInput;
					return input?.items && {
						title: input.title, busy: input.busy,
						items: input.items.map(({ type, label, description, detail }) => ({ type, label, description, detail })),
					};
				},
				invalidations: () => invalidations,
				dispose: () => graph.dispose(),
			};
		});
	}, { root: workbenchFsPath(workspace), command });
}

async function capture(name) {
	await page.screenshot({ path: path.join(evidence, name + '.png'), scale: 'css' });
	report.screenshots.push(name + '.png');
}

async function open(file, line = 3, column = 19) {
	assert.equal(await driver.evaluate((d, args) => d.open(...args), [file, line, column]), file + ':' + line + ':' + column);
}

const pairs = values => values.map(({ name, at }) => [name, at]);
const sorted = values => values.toSorted((a, b) => a[1].localeCompare(b[1]));

async function query(file, expected, { line = 3, changed = false, keepPicker = false } = {}) {
	if (!keepPicker) { await open(file, line); }
	const started = performance.now();
	const attempts = [];
	let result;
	do {
		result = await driver.evaluate(d => d.query());
		attempts.push({ status: result.status, calls: result.calls.length });
		// Provider registration can precede the initial project load. Later,
		// the language server and workbench see independent notifications.
		const loading = !report.queries.length && ['unavailable', 'failed', 'no-symbol', 'empty'].includes(result.status);
		if (!loading && result.status !== 'stale' && (!changed || JSON.stringify(sorted(pairs(result.calls))) === JSON.stringify(sorted(expected)))) { break; }
		await delay(150);
	} while (performance.now() - started < 12000);
	const { status, target, calls, unresolved, references } = result;
	report.queries.push({ stage, file, line, status, attempts, ms: Math.round(performance.now() - started),
		target: target?.at, calls: pairs(calls), unresolved: pairs(unresolved), references });
	assert.equal(status, 'ready');
	assert.equal(result.truncated, false);
	assert.equal(target.at, file + ':3:17');
	assert.equal(target.end, 22);
	assert.equal(target.name, 'parse');
	assert.ok(target.id);
	assert.deepEqual(sorted(pairs(calls)), sorted(expected));
	assert.deepEqual(pairs(unresolved), file === 'left.ts' || unresolved.length ? [dynamic] : []);
	for (const item of unresolved) { assert.equal(item.reason, 'dynamic'); }
	for (const item of calls) {
		assert.ok(item.id && item.id !== target.id && !item.reason);
		assert.equal(item.id, calls.find(call => call.name === item.name).id);
	}
	assert.equal(new Set(calls.map(call => call.id)).size, new Set(expected.map(([name]) => name)).size);
	assert.equal(new Set(references).size, references.length);
	assert.ok(!references.some(at => at.startsWith('shadow.ts:3:')));
	return result;
}

async function show(graph, refresh = false) {
	if (refresh) { await picker().locator('.codicon-refresh:visible').first().click(); }
	else { await driver.evaluate(d => d.show()); }
	await page.waitForFunction(([d, title]) => {
		const state = d.picker();
		return state?.title === title && !state.busy;
	}, [driver, title]);
	await picker().locator('.quick-input-title').filter({ hasText: title }).waitFor();
	const state = await driver.evaluate(d => d.picker());
	const labels = ['静态调用 (' + graph.calls.length + ')'];
	if (graph.unresolved.length) { labels.push('未解析 (' + graph.unresolved.length + ')'); }
	assert.deepEqual(state.items.filter(item => item.type === 'separator').map(item => item.label), labels);
	for (const label of labels) { await picker().getByText(label, { exact: true }).first().waitFor(); }
	const items = state.items.filter(item => item.type !== 'separator');
	assert.deepEqual(items.map(item => [item.label, item.description]), pairs([...graph.calls, ...graph.unresolved]));
	const entries = picker().locator('.quick-input-list-entry:visible');
	await entries.nth(items.length - 1).waitFor();
	assert.equal(await entries.count(), items.length);
	for (const [i, item] of items.entries()) {
		const entry = entries.filter({ hasText: item.description });
		assert.ok((await entry.innerText()).includes(item.label));
		if (i >= graph.calls.length) {
			assert.match(item.detail, /动态调用/);
			assert.ok((await entry.innerText()).includes(item.detail));
		}
	}
}

async function invalidate(change) {
	const count = await driver.evaluate(d => d.invalidations());
	await change();
	await picker().locator('.quick-input-title').filter({ hasText: / · 已失效$/ }).waitFor();
	await picker().locator('.quick-input-list-entry:visible').first().waitFor({ state: 'hidden' });
	assert.deepEqual((await driver.evaluate(d => d.picker())).items, []);
	await picker().getByText('项目已变化', { exact: false }).first().waitFor();
	assert.ok(await driver.evaluate(d => d.invalidations()) > count);
	await capture(stage + '-stale');
}

async function dismiss() {
	await page.keyboard.press('Escape');
	await picker().waitFor({ state: 'hidden' });
}

async function baseline() {
	stage = 'baseline';
	await open('left.ts');
	report.extension = await driver.evaluate(d => d.activate());
	await page.waitForFunction(d => d.ready(), driver, { timeout: 45000 });
	const base = await query('left.ts', original);
	assert.ok(base.references.includes('unused.ts:2:22'), 'A saved function reference is not a call');
	assert.ok(!base.references.some(ref => ref.startsWith('other.ts:')));
	for (const line of [1, 2]) {
		const signature = await query('left.ts', original, { line });
		assert.equal(signature.target.id, base.target.id);
	}
	const right = await query('right.ts', other);
	assert.notEqual(right.target.id, base.target.id);
	await open('direct.ts', 2, 19);
	const empty = await driver.evaluate(d => d.query());
	assert.equal(empty.status, 'empty');
	assert.equal(empty.target.name, 'direct');
	assert.deepEqual(empty.calls, []);
	assert.deepEqual(empty.unresolved, []);
	await open('direct.ts', 3, 14);
	assert.equal((await driver.evaluate(d => d.query())).status, 'no-symbol');
	report.checks.push('A function with no callers and a cursor on a call site give different results');
	report.checks.push('Two signatures and implementation share a declaration. Six calls plus one unresolved conditional receiver. Unrelated, shadowed and non-call references excluded.');

	stage = 'navigate';
	await open('left.ts', 1);
	await show(base);
	await capture('overloads');
	await picker().locator('input:visible').first().fill('viaBarrel');
	await picker().locator('.quick-input-list-entry:visible').filter({ hasText: 'forward.ts:3:10' }).waitFor();
	await page.keyboard.press('Enter');
	await picker().waitFor({ state: 'hidden' });
	await page.waitForFunction(d => d.selection()?.at === 'forward.ts:3:10', driver);
	assert.equal((await driver.evaluate(d => d.selection())).text, 'convert');
	await capture('through-barrel');
	report.checks.push('Keyboard selection jumped to the actual invocation of the re-export, including its exact range');
	return { base, right };
}

async function update({ base, right }) {
	const old = path.join(workspace, 'alias.ts');
	const current = path.join(workspace, 'renamed.ts');
	stage = 'rename';
	// The graph inspected through the service and the command own separate
	// watchers. Both should invalidate on the same real external change.
	const before = await query('left.ts', original);
	await show(before);
	await invalidate(async () => {
		await fs.rename(old, current);
		await fs.writeFile(current, moved);
	});
	const renamedGraph = await query('left.ts', [...rows, ...renamed], { changed: true, keepPicker: true });
	assert.equal(renamedGraph.target.id, base.target.id);
	assert.notEqual(renamedGraph.calls.find(call => call.name === 'alias').id, base.calls.find(call => call.name === 'alias').id);
	assert.ok(!renamedGraph.references.some(ref => ref.startsWith('alias.ts:')));
	await show(renamedGraph, true);
	await capture('moved');

	stage = 'retarget';
	await invalidate(() => fs.writeFile(current, moved.replace('./left', './right')));
	const remaining = await query('left.ts', rows, { changed: true, keepPicker: true });
	assert.ok(!remaining.references.some(ref => ref.startsWith('renamed.ts:')));
	await show(remaining, true);
	await dismiss();
	const switched = await query('right.ts', [...other, ...renamed], { changed: true });
	assert.equal(switched.target.id, right.target.id);
	await show(switched);
	await capture('retargeted');

	stage = 'delete';
	await invalidate(() => fs.unlink(current));
	const removed = await query('right.ts', other, { changed: true, keepPicker: true });
	assert.ok(!removed.references.some(ref => ref.startsWith('renamed.ts:')));
	await show(removed, true);
	await capture('removed');
	await dismiss();
	await query('left.ts', rows);
	report.checks.push('Renaming, moving both sites, changing the import target and deleting the file invalidated open results. Refresh and new queries matched the updated project.');
}

try {
	await start();
	driver = await connect();
	await update(await baseline());
	assert.equal(report.pageErrors, 0);
	assert.equal(report.modelRequests, 0);
	await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	console.error(stage, report, await driver?.evaluate(d => d.picker()).catch(() => undefined));
	await page?.screenshot({ path: path.join(evidence, 'error.png'), scale: 'css' }).catch(() => {});
	throw error;
} finally {
	await driver?.evaluate(d => d.dispose()).catch(() => {});
	await driver?.dispose().catch(() => {});
	await app?.close().catch(() => {});
	await fs.rm(tmp, { recursive: true, force: true });
}
