/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';

const output = path.resolve('.build/ai-compatibility');
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-studio-compatibility-')));
const project = path.join(root, '兼容验证');
const profile = path.join(root, 'profile');
const report = { platform: process.platform, arch: process.arch, checks: [], modelRequests: 0, errors: 0 };
let app, page;
const capture = name => page.screenshot({ path: path.join(output, name + '.png'), scale: 'css' });

async function services() {
	return page.evaluateHandle(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [
			{ WorkbenchContributionsRegistry }, { IChatAgentService }, { IChatWidgetService, ChatViewContainerId, ChatViewId },
			{ ICommandService }, { IConfigurationService }, { IWorkspaceContextService }, { URI }, { IEditorService },
			{ IProductService }, { IPreferencesService },
		] = await Promise.all([
			'workbench/common/contributions', 'workbench/contrib/chat/common/participants/chatAgents', 'workbench/contrib/chat/browser/chat',
			'platform/commands/common/commands', 'platform/configuration/common/configuration', 'platform/workspace/common/workspace',
			'base/common/uri', 'workbench/services/editor/common/editorService', 'platform/product/common/productService',
			'workbench/services/preferences/common/preferences',
		].map(mod => import(base + mod + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const models = accessor.get(IChatAgentService);
			const widgets = accessor.get(IChatWidgetService);
			const editors = accessor.get(IEditorService);
			const configuration = accessor.get(IConfigurationService);
			const commands = accessor.get(ICommandService);
			let chatReveals = 0;
			const listener = commands.onDidExecuteCommand(({ commandId }) => {
				if (commandId === 'ai.chat.open') { chatReveals++; }
			});
			const product = accessor.get(IProductService);
			const preferences = accessor.get(IPreferencesService);
			const resource = URI.joinPath(accessor.get(IWorkspaceContextService).getWorkspace().folders[0].uri, 'hello.ts');
			return {
				extension: product.defaultChatAgent?.chatExtensionId,
				defaults: () => ['ask', 'edit', 'agent'].map(mode => models.getDefaultAgent('panel', mode)?.id),
				aliases: [ChatViewContainerId, ChatViewId + '.open', ChatViewId + '.focus'],
				session: () => widgets.lastFocusedWidget?.viewModel?.sessionResource.toString(),
				chatReveals: () => chatReveals,
				endObservation: () => listener.dispose(),
				focused: () => !!widgets.lastFocusedWidget?.inputEditor.hasTextFocus(),
				openFile: async () => { await editors.openEditor({ resource, options: { pinned: true } }); },
				fileFocused: () => !!editors.activeTextEditorControl?.hasTextFocus?.() && editors.activeEditor?.resource?.toString() === resource.toString(),
				reveal: async id => { await commands.executeCommand(id); },
				update: async ([id, value]) => { await configuration.updateValue(id, value); },
				settings: async id => { await preferences.openSettings({ query: '@id:' + id, jsonEditor: false }); },
			};
		});
	});
}

try {
	await fs.mkdir(output, { recursive: true });
	await fs.mkdir(project);
	await fs.writeFile(path.join(project, 'hello.ts'), 'export const hello = 1;\n');
	await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false,
	}));
	app = await launchDesktop(project, profile, path.join(root, 'extensions'), ['--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server']);
	page = await app.firstWindow();
	page.setDefaultTimeout(10000);
	page.on('pageerror', () => report.errors++);
	await page.route(/^https?:/, route => {
		if (/\/(models|chat\/completions|messages|responses|embeddings)\b/.test(route.request().url())) { report.modelRequests++; }
		return route.abort();
	});
	await page.locator('.studio-basic .studio-welcome h1:visible').waitFor({ timeout: 45000 });
	const driver = await services();
	assert.equal(await driver.evaluate(d => d.extension), '');
	assert.deepEqual(await driver.evaluate(d => d.defaults()), ['ai-studio.chat', 'ai-studio.chat', 'ai-studio.chat']);
	assert.equal(await page.locator('.studio-setup:visible').innerText(), '连接模型');
	const bar = page.locator('[id="ai.statusBar"]');
	assert.equal(await bar.isVisible(), false);
	await capture('welcome');
	report.checks.push('Empty extension ID, local default in Ask, Edit and Agent, basic welcome and hidden status bar');
	const focusChat = async () => {
		await page.waitForFunction(d => d.focused(), driver);
		await page.locator('.studio-thread .interactive-input-part:visible').last().waitFor();
	};
	const openFile = async () => {
		await driver.evaluate(d => d.openFile());
		await page.waitForFunction(d => d.fileFocused(), driver);
	};
	await openFile();
	const revealShortcut = process.platform === 'darwin' ? 'Meta+l' : 'Control+l';
	await page.keyboard.press(revealShortcut);
	await focusChat();
	await page.waitForFunction(d => d.chatReveals() === 1, driver);
	const draft = '保留这条兼容测试草稿';
	await page.keyboard.insertText(draft);
	await page.getByText(draft, { exact: true }).first().waitFor();
	const session = await driver.evaluate(d => d.session());
	assert.ok(session);
	await page.keyboard.press(revealShortcut);
	await page.waitForFunction(d => d.chatReveals() === 2, driver);
	await driver.evaluate(d => d.endObservation());
	await focusChat();
	assert.equal(await driver.evaluate(d => d.session()), session);
	await page.getByText(draft, { exact: true }).first().waitFor();
	const aliases = await driver.evaluate(d => d.aliases);
	for (const alias of aliases) {
		await openFile();
		await driver.evaluate((d, id) => d.reveal(id), alias);
		await focusChat();
		assert.equal(await driver.evaluate(d => d.session()), session);
		await page.getByText(draft, { exact: true }).first().waitFor();
	}
	report.checks.push('Physical chat shortcut from the file editor and a draft invoked ai.chat.open. The second press and all three legacy view commands preserved the session and draft');
	await driver.evaluate(d => d.update(['aiStudio.advancedMode', true]));
	await page.locator('.studio-advanced').first().waitFor();
	await bar.filter({ hasText: '配置模型' }).waitFor();
	await driver.evaluate(d => d.update(['ai.modelId', 'offline-compat']));
	await bar.filter({ hasText: 'offline-compat' }).waitFor();
	await driver.evaluate(d => d.update(['ai.modelName', '兼容验证模型']));
	await bar.filter({ hasText: '兼容验证模型' }).waitFor();
	await capture('status');
	report.checks.push('Advanced status switches from setup to the configured model ID and then the local display name');
	await driver.evaluate(d => d.settings('ai.completion.enabled'));
	await page.locator('[data-key="ai.completion.enabled"]:visible').first().waitFor();
	await capture('settings');
	report.checks.push('Advanced settings search resolves the local inline completion switch by exact ID');
	assert.equal(report.modelRequests, 0);
	assert.equal(report.errors, 0);
	await driver.dispose();
	await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
	console.log(JSON.stringify(report));
} catch (error) {
	console.error(report);
	await capture('error').catch(() => {});
	throw error;
} finally {
	await app?.close().catch(() => {});
	await fs.rm(root, { recursive: true, force: true });
}
