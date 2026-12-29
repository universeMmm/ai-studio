/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Real desktop services, offline fixture providers. This does not certify SSH,
// a remote extension host, network reconnection or an external machine.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from './desktop.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-uri-index-'));
const workspace = path.join(tmp, 'providers.code-workspace'), profile = path.join(tmp, 'profile');
const output = '.build/ui-redesign';
const report = {
	generatedAt: new Date().toISOString(), platform: process.platform, arch: process.arch,
	environment: 'Electron workbench with offline FileSystemProvider fixtures', externalHostsVerified: false, checks: {}, screenshots: [],
};
let app, page, stage = 'setup';
try {
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(workspace, JSON.stringify({ folders: [] }));
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'window.dialogStyle': 'custom',
		'ai.index.enabled': false, 'files.exclude': { '**/*.js': { when: '$(basename).ts' } },
	}));
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'));
	page = await app.firstWindow();
	page.setDefaultTimeout(30000);
	// Mount the synthetic providers after the workbench has restored its
	// configuration. The shell can appear before startup settings settle.
	await page.locator('.studio-session-navigation').waitFor();
	const inspector = page.locator('.studio-inspector:visible');
	const status = inspector.locator('.studio-index-source[role="status"]');
	async function openIndex() {
		await page.locator('button.studio-review:visible').click();
		await inspector.locator('button[data-focus="metric:context"]:visible, button[data-focus="context"]:visible').first().click();
		await status.first().waitFor();
	}
	async function capture(name) {
		await fs.mkdir(output, { recursive: true });
		await page.mouse.move(0, 0);
		const file = 'studio-index-uri-' + name + '.png';
		await inspector.screenshot({ path: path.join(output, file), scale: 'css', animations: 'disabled' });
		report.screenshots.push(file);
	}
	stage = 'register providers and mount roots';
	await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const { ILifecycleService, LifecyclePhase } = await import(base + 'workbench/services/lifecycle/common/lifecycle.js');
		const [contributions, index, files, workspace, config, commands, editor, event, uri] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/aiIndexService', 'platform/files/common/files',
			'platform/workspace/common/workspace', 'platform/configuration/common/configuration', 'platform/commands/common/commands',
			'workbench/services/editor/common/editorService', 'base/common/event', 'base/common/uri',
		].map(name => import(base + name + '.js')));
		const instantiation = contributions.WorkbenchContributionsRegistry.INSTANCE.instantiationService;
		await instantiation.invokeFunction(accessor => accessor.get(ILifecycleService).when(LifecyclePhase.Restored));
		const f = window.uriIndex = instantiation.invokeFunction(accessor => ({
			index: accessor.get(index.IAIIndexService), files: accessor.get(files.IFileService), workspace: accessor.get(workspace.IWorkspaceContextService),
			config: accessor.get(config.IConfigurationService), target: config.ConfigurationTarget.USER_LOCAL,
			commands: accessor.get(commands.ICommandService), editors: accessor.get(editor.IEditorService),
		}));
		const { FileType, FileSystemProviderCapabilities: Capability, FileSystemProviderErrorCode, createFileSystemProviderError } = files;
		f.roots = ['studio-peer://host-a/workspace', 'studio-peer://host-b/workspace', 'studio-readonly://host-a/workspace'].map(value => uri.URI.parse(value));
		f.resource = (i, name = 'same.ts') => uri.URI.joinPath(f.roots[i], name);
		f.data = new Map(); f.offline = new Set(); f.reads = []; f.writes = 0;
		f.put = (i, text, name) => f.data.set(f.resource(i, name).toString(), new TextEncoder().encode(text));
		f.roots.forEach((_, i) => f.put(i, 'header\nDOCUMENT_' + i + '\n'));
		f.put(0, 'EXCLUDED', '.env'); f.put(0, 'EXCLUDED', 'same.js');
		const changes = new event.Emitter();
		f.updated = i => changes.fire([{ type: files.FileChangeType.UPDATED, resource: f.resource(i) }]);
		const check = resource => {
			if (f.offline.has(resource.scheme + '://' + resource.authority)) { throw createFileSystemProviderError('offline', FileSystemProviderErrorCode.Unavailable); }
		};
		const data = resource => {
			check(resource);
			const entry = f.data.get(resource.toString());
			if (!entry) { throw createFileSystemProviderError('missing', FileSystemProviderErrorCode.FileNotFound); }
			return entry;
		};
		const refuse = async () => { f.writes++; throw createFileSystemProviderError('read only', FileSystemProviderErrorCode.NoPermissions); };
		const provider = readOnly => ({
			capabilities: Capability.FileReadWrite | Capability.PathCaseSensitive | (readOnly ? Capability.Readonly : 0),
			onDidChangeCapabilities: event.Event.None, onDidChangeFile: readOnly ? event.Event.None : changes.event,
			watch: () => ({ dispose() {} }),
			stat: async resource => {
				check(resource);
				const directory = resource.path === '/' || resource.path === '/workspace';
				return { type: directory ? FileType.Directory : FileType.File, size: directory ? 0 : data(resource).length, ctime: 1, mtime: 1 };
			},
			readdir: async resource => {
				check(resource);
				const prefix = resource.toString() + '/';
				return [...f.data.keys()].filter(key => key.startsWith(prefix)).map(key => [key.slice(prefix.length), FileType.File]);
			},
			readFile: async resource => {
				f.reads.push(resource.toString());
				if (f.hold && resource.path === '/workspace/hold.ts') { f.blocked = true; await f.hold; }
				return data(resource);
			},
			mkdir: refuse, writeFile: refuse, delete: refuse, rename: refuse,
		});
		f.registrations = [f.files.registerProvider('studio-peer', provider(false)), f.files.registerProvider('studio-readonly', provider(true))];
		f.status = i => f.index.stats.sources?.find(source => source.root.toString() === f.roots[i].toString());
		f.hits = async (i, query) => (await f.index.search(query, 10, undefined, f.roots[i])).map(hit => [hit.resource?.toString(), hit.startLine]);
		// Finish the profile write before changing workspace folders and starting
		// provider discovery. Verify both operations independently.
		await f.config.updateValue('ai.index.enabled', true, {}, f.target, { donotNotifyError: true });
		if (!f.config.getValue('ai.index.enabled')) { throw new Error('Local index preference did not change'); }
		await f.workspace.updateFolders(f.roots.map((uri, i) => ({ uri, name: 'Fixture ' + (i + 1) })), []);
	});
	await page.waitForFunction(() => {
		const f = window.uriIndex;
		return f.index.isReady && f.index.stats.sources?.length === 3 && f.index.stats.sources.every(source => source.state === 'ready');
	});
	stage = 'root identity and read-only keyword search';
	async function hits(i, query) { return page.evaluate(({ i, query }) => window.uriIndex.hits(i, query), { i, query }); }
	const urls = ['studio-peer://host-a/workspace/same.ts', 'studio-peer://host-b/workspace/same.ts', 'studio-readonly://host-a/workspace/same.ts'];
	for (const [i, url] of urls.entries()) { assert.deepEqual(await hits(i, 'DOCUMENT_' + i), [[url, 2]]); }
	assert.deepEqual(await hits(0, 'EXCLUDED'), []);
	assert.equal(await page.evaluate(() => window.uriIndex.status(2).readOnly), true);
	assert.deepEqual(await page.evaluate(() => window.uriIndex.index.search('DOCUMENT_', 10, undefined, undefined, 'local')), []);
	report.checks.distinctSources = true;

	stage = 'disconnect, independent refresh and recovery';
	await page.evaluate(async () => {
		const f = window.uriIndex;
		f.offline.add('studio-peer://host-a');
		await f.index.reindex(f.roots[0]);
		f.beforeChange = f.status(1).lastIndexedAt;
		f.put(1, 'header\nSECOND_UPDATED'); f.updated(1);
	});
	await page.waitForFunction(() => {
		const f = window.uriIndex, status = f.status(1);
		return status.receivedChanges && status.state === 'ready' && status.lastIndexedAt > f.beforeChange;
	});
	assert.equal(await page.evaluate(() => window.uriIndex.status(0).state), 'offline');
	assert.deepEqual(await hits(0, 'DOCUMENT_0'), [[urls[0], 2]]);
	assert.deepEqual(await hits(1, 'SECOND_UPDATED'), [[urls[1], 2]]);
	await openIndex();
	await status.nth(0).filter({ hasText: '快照于' }).waitFor();
	assert.equal(await status.count(), 3);
	assert.doesNotMatch(await status.allTextContents().then(items => items.join(' ')), /host-[ab]|DOCUMENT_/);
	await capture('multiple');
	await page.evaluate(() => {
		const f = window.uriIndex;
		f.offline.clear(); f.data.delete(f.resource(0).toString()); f.data.delete(f.resource(0, 'same.js').toString());
	});
	await inspector.locator('button[data-focus="uri-index-0-refresh"]').click();
	await page.waitForFunction(() => window.uriIndex.status(0).state === 'ready' && window.uriIndex.status(0).totalFiles === 0);
	assert.deepEqual(await hits(0, 'DOCUMENT_0'), []);
	report.checks.offlineSnapshotAndRecovery = true;

	stage = 'manual refresh without watcher and keyboard navigation to original URI';
	await page.evaluate(() => {
		const f = window.uriIndex;
		f.beforeChange = f.status(2).lastIndexedAt;
		f.put(2, 'header\nMANUAL_UPDATE');
	});
	assert.deepEqual(await hits(2, 'MANUAL_UPDATE'), []);
	await inspector.locator('button[data-focus="uri-index-2-refresh"]').press('Enter');
	await page.waitForFunction(() => window.uriIndex.status(2).lastIndexedAt > window.uriIndex.beforeChange);
	assert.deepEqual(await hits(2, 'MANUAL_UPDATE'), [[urls[2], 2]]);
	for (const [i, query] of [[1, 'SECOND_UPDATED'], [2, 'MANUAL_UPDATE']]) {
		await openIndex();
		await inspector.locator('button[data-focus="uri-index-' + i + '"]').press('Enter');
		const input = page.locator('.quick-input-widget:visible input').first();
		await input.fill(query); await input.press('Enter');
		await page.locator('.quick-input-widget:visible .monaco-list-row').filter({ hasText: 'same.ts' }).first().waitFor();
		await page.keyboard.press('Enter');
		await page.waitForFunction(expected => {
			const editor = window.uriIndex.editors;
			return editor.activeEditor?.resource?.toString() === expected && editor.activeTextEditorControl?.getSelection?.()?.startLineNumber === 2;
		}, urls[i]);
	}
	report.checks.manualRefreshAndNavigation = true;
	stage = 'cancel pending provider read and resume';
	await page.evaluate(() => {
		const f = window.uriIndex;
		f.put(2, 'PENDING_DOCUMENT', 'hold.ts');
		f.hold = new Promise(resolve => { f.resume = resolve; });
		f.refresh = f.index.reindex(f.roots[2]);
	});
	await page.waitForFunction(() => window.uriIndex.blocked);
	await page.evaluate(async () => {
		const f = window.uriIndex;
		await f.commands.executeCommand('ai.index.cancel');
		await f.refresh;
		f.resume(); f.hold = undefined;
	});
	assert.equal(await page.evaluate(() => window.uriIndex.status(2).state), 'cancelled');
	assert.deepEqual(await hits(2, 'PENDING_DOCUMENT'), []);
	assert.deepEqual(await hits(2, 'MANUAL_UPDATE'), [[urls[2], 2]]);
	await page.evaluate(() => window.uriIndex.commands.executeCommand('ai.reindex'));
	assert.deepEqual(await hits(2, 'PENDING_DOCUMENT'), [['studio-readonly://host-a/workspace/hold.ts', 1]]);
	report.checks.cancelAndResume = true;
	stage = 'single read-only root, visible inspector controls and click navigation';
	await page.evaluate(async () => {
		const f = window.uriIndex;
		await f.workspace.updateFolders([], f.roots.slice(0, 2));
	});
	await page.waitForFunction(() => {
		const f = window.uriIndex;
		return f.workspace.getWorkspace().folders.length === 1 && f.index.stats.sources?.length === 1 && f.status(2)?.state === 'ready';
	});
	assert.deepEqual(await hits(1, 'SECOND_UPDATED'), []);
	await openIndex();
	await status.first().filter({ hasText: '可手动刷新' }).waitFor();
	assert.equal(await status.count(), 1);
	await page.evaluate(() => {
		const f = window.uriIndex;
		f.beforeChange = f.status(2).lastIndexedAt;
		f.put(2, 'line one\nline two\nSINGLE_ROOT', 'single.ts');
	});
	await inspector.getByRole('button', { name: /^刷新来源 1/ }).click();
	await page.waitForFunction(() => window.uriIndex.status(2).lastIndexedAt > window.uriIndex.beforeChange);
	await status.first().filter({ hasText: '3 个文件' }).waitFor();
	await capture('virtual');
	await inspector.getByRole('button', { name: /^搜索来源 1/ }).click();
	const search = page.locator('.quick-input-widget:visible input').first();
	await search.fill('SINGLE_ROOT'); await search.press('Enter');
	await page.locator('.quick-input-widget:visible .monaco-list-row').filter({ hasText: 'single.ts' }).first().click();
	await page.waitForFunction(() => {
		const editor = window.uriIndex.editors;
		return editor.activeEditor?.resource?.toString() === 'studio-readonly://host-a/workspace/single.ts'
			&& editor.activeTextEditorControl?.getSelection?.()?.startLineNumber === 3;
	});
	report.checks.singleVirtualRoot = true;
	stage = 'provider file limit';
	await page.evaluate(async () => {
		const f = window.uriIndex;
		f.put(2, 'extra', 'additional.ts');
		await f.config.updateValue('ai.index.maxFiles', 1, {}, f.target, { donotNotifyError: true });
	});
	await page.waitForFunction(() => window.uriIndex.status(2)?.limited && window.uriIndex.status(2).totalFiles === 1);
	assert.equal(await page.evaluate(() => window.uriIndex.writes), 0);
	report.checks.boundedReadOnlyIndex = true;
	report.pass = true;
} catch (error) {
	report.pass = false;
	report.failure = { stage, error: error.stack ?? String(error) };
	report.saved = await fs.readFile(path.join(profile, 'User', 'settings.json'), 'utf8').then(text => /"ai\.index\.enabled"\s*:\s*true/.test(text), () => undefined);
	report.sources = await page?.evaluate(() => window.uriIndex?.index.stats.sources?.map(({ state, totalFiles }) => ({ state, totalFiles }))).catch(() => undefined);
	report.mount = await page?.evaluate(() => {
		const fixture = window.uriIndex;
		return fixture && {
			folders: fixture.workspace.getWorkspace().folders.length,
			configured: fixture.config.getValue('ai.index.enabled'),
			userLocal: fixture.config.inspect('ai.index.enabled').userLocalValue, workspace: fixture.config.inspect('ai.index.enabled').workspaceValue,
			enabled: fixture.index.stats.enabled,
			ready: fixture.index.isReady,
			state: fixture.index.stats.state,
		};
	}).catch(() => undefined);
	process.exitCode = 1;
} finally {
	await app?.close().catch(() => {});
	await fs.mkdir(output, { recursive: true });
	await fs.writeFile(path.join(output, 'studio-index-uri-report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report, null, 2));
	await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
