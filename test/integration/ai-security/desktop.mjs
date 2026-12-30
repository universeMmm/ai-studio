/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchDesktop } from '../ai-index/desktop.mjs';
import { beginSuite, saveReport } from './ci-report.mjs';

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ai-security-desktop-')));
const workspace = path.join(tmp, 'workspace'), profile = path.join(tmp, 'profile');
const report = await beginSuite('desktop');
async function checkApprovalRequired(page, command) {
	// A workspace or policy denial did not exercise the approval path.
	const result = await page.evaluate(command => window.securityFixture.createTool().executeCall('run_command', { command }), command);
	assert.equal(result.outcome, 'denied');
	assert.equal(result.text, '[REQUIRES_APPROVAL] Command: ' + command);
}
// Run only after the desktop itself rejected startup. No injected policy,
// fake command status or replacement IPC handler is involved.
async function verifyBlockedTask(page) {
	const result = await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [contributions, tools, tasks, files, log, diffs, index, markers, workspaces, config] = await Promise.all([
			'workbench/common/contributions.js', 'platform/ai/browser/toolExecutor.js', 'platform/ai/common/taskManager.js',
			'platform/files/common/files.js', 'platform/log/common/log.js', 'platform/ai/common/diffRecorder.js', 'platform/ai/browser/aiIndexService.js',
			'platform/markers/common/markers.js', 'platform/workspace/common/workspace.js', 'platform/configuration/common/configuration.js',
		].map(name => import(base + name)));
		const manager = new tasks.TaskManager();
		const executor = contributions.WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => new tools.ToolExecutor(
			a.get(files.IFileService), a.get(log.ILogService), a.get(diffs.IDiffRecorder), a.get(index.IAIIndexService), a.get(markers.IMarkerService),
			a.get(workspaces.IWorkspaceContextService), a.get(config.IConfigurationService), undefined, manager));
		const edit = await executor.executeCall('write_file', { path: 'result.txt', content: 'retained' });
		if (edit.outcome !== 'success') { throw new Error('Initial fixture edit failed'); }
		const test = manager.create('Run tests', 'Review results');
		const independent = manager.create('Summarize changes', '');
		const dependent = manager.create('Report test results', '', undefined, [], [test.id]);
		manager.update(test.id, { status: 'in_progress' });
		const attempt = await executor.executeCall('run_command', { command: 'npm test', taskId: test.id }, undefined, async () => true);
		const forced = await executor.executeCall('TaskUpdate', { id: test.id, status: 'completed' });
		const blocked = await executor.executeCall('run_command', { command: 'pwd', taskId: dependent.id });
		const read = await executor.executeCall('read_file', { path: 'result.txt' });
		if (read.outcome !== 'success' || !read.text.includes('retained')) { throw new Error('Retained fixture unavailable'); }
		await executor.executeCall('TaskUpdate', { id: independent.id, status: 'completed', description: 'result.txt' });
		return { code: attempt.code, message: attempt.text, blocked: blocked.outcome, forced: forced.outcome,
			recorded: tasks.taskCommandBlock(test)?.message === attempt.text, states: [test.status, dependent.status, independent.status] };
	});
	assert.equal(result.code, 'studio.commandNotRun');
	assert.match(result.message, /测试未运行.+/);
	assert.equal(result.recorded, true);
	assert.deepEqual([result.blocked, result.forced], ['denied', 'error']);
	assert.deepEqual(result.states, ['pending', 'pending', 'completed']);
	assert.equal(await fs.readFile(path.join(workspace, 'result.txt'), 'utf8'), 'retained');
	report.unavailableTask = result;
}
let app;
try {
	await fs.mkdir(workspace); await fs.mkdir(path.join(profile, 'User'), { recursive: true });
	await fs.writeFile(path.join(profile, 'User', 'settings.json'), JSON.stringify({
		'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
		'extensions.autoCheckUpdates': false, 'extensions.autoUpdate': false, 'ai.index.enabled': false,
		'ai.apiType': 'openai', 'ai.apiBase': 'https://fixture.invalid/v1', 'ai.apiKey': 'synthetic-legacy',
	}));
	app = await launchDesktop(workspace, profile, path.join(tmp, 'extensions'));
	report.electron = await app.evaluate(() => process.versions.electron);
	const page = await app.firstWindow(); page.setDefaultTimeout(60000);
	await page.locator('.monaco-workbench').waitFor();
	// Commit each result in the test process. A later IPC failure or a lost
	// renderer must not erase evidence from the checks that already finished.
	await page.evaluate(async () => {
		const base = location.href.split('/out/')[0] + '/out/';
		const [contributions, tools, configuration, credentials, registry, configRegistry, commands, models] = await Promise.all([
			'vs/workbench/common/contributions.js', 'vs/platform/ai/browser/toolExecutor.js',
			'vs/platform/configuration/common/configuration.js', 'vs/platform/ai/browser/credentialService.js',
			'vs/platform/registry/common/platform.js', 'vs/platform/configuration/common/configurationRegistry.js',
			'vs/platform/commands/common/commands.js', 'vs/workbench/contrib/chat/common/languageModelsConfiguration.js',
		].map(name => import(base + name)));
		const service = contributions.WorkbenchContributionsRegistry.INSTANCE.instantiationService;
		window.securityFixture = service.invokeFunction(accessor => ({
			config: accessor.get(configuration.IConfigurationService), keys: accessor.get(credentials.IAIKeychainService),
			commands: accessor.get(commands.ICommandService), models: accessor.get(models.ILanguageModelsConfigurationService),
			createTool: () => service.createInstance(tools.ToolExecutor), target: configuration.ConfigurationTarget.USER_LOCAL,
		}));
		const properties = registry.Registry.as(configRegistry.Extensions.Configuration).getConfigurationProperties();
		if (properties['ai.apiKey']) { throw new Error('Legacy key must be absent from Settings UI/schema'); }
		if (properties['ai.commandSandbox'].default !== 'required') { throw new Error('Sandbox must default to required'); }
	});
	report.checks.hiddenLegacySetting = true;
	await page.evaluate(async () => {
		const f = window.securityFixture;
		// The shared desktop launcher explicitly selects in-memory secret storage.
		if (await f.keys.getApiKey() !== undefined) { throw new Error('Ephemeral storage must not adopt a plaintext key'); }
		if (f.config.inspect('ai.apiKey').userLocalValue !== 'synthetic-legacy') { throw new Error('Legacy recovery value must remain intact'); }
	});
	report.checks.ephemeralMigrationPreservesRecovery = true;
	const pwd = await page.evaluate(() => window.securityFixture.createTool().executeCall('run_command', { command: 'pwd' }));
	if (pwd.code === 'studio.commandNotRun') {
		report.blocked = pwd.text;
		await verifyBlockedTask(page);
	} else {
		assert.equal(pwd.outcome, 'success', 'Sandbox IPC failed: ' + pwd.text);
		report.checks.sandboxViaDesktopIpc = true;
	}
	await checkApprovalRequired(page, 'git status');
	report.checks.externalCommandApproval = true;
	if (!report.blocked) {
		await page.evaluate(async () => {
			const f = window.securityFixture;
			await f.config.updateValue('ai.commandApproval', 'all', f.target);
			const tool = f.createTool();
			let approvals = 0;
			const repeat = () => tool.executeCall('run_command', { command: 'echo approval-fixture' }, undefined, async () => ++approvals === 1);
			const first = await repeat();
			if (first.outcome !== 'success' || first.text.trim() !== 'approval-fixture') { throw new Error('Approved IPC command failed: ' + first.text); }
			const second = await repeat();
			if (approvals !== 2 || second.outcome !== 'denied' || !second.text.includes('declined')) { throw new Error('Approval must not carry over to repeated commands'); }
		});
		report.checks.perCommandApproval = true;
	}
	await page.evaluate(async () => {
		const f = window.securityFixture;
		await f.config.updateValue('ai.commandSandbox', 'off', f.target);
		await f.config.updateValue('ai.commandApproval', 'none', f.target);
	});
	await checkApprovalRequired(page, 'echo fixture');
	report.checks.unsandboxedApproval = true;
	await page.evaluate(async () => {
		const f = window.securityFixture;
		await f.config.updateValue('ai.commandSandbox', 'required', f.target);
		await f.config.updateValue('ai.commandApproval', 'unsafe', f.target);
		await f.models.addLanguageModelsProviderGroup({ vendor: 'ai-studio', name: 'Legacy fixture', settings: { 'Legacy fixture': { apiType: 'openai', endpoint: 'https://fixture.invalid/v1', modelId: 'fixture', apiKey: 'synthetic-model-legacy' } } });
		await f.commands.executeCommand('chat.modelConfiguration.open');
	});
	await page.locator('.model-configuration-select').filter({ hasText: 'Legacy fixture' }).click();
	assert.equal(await page.locator('.model-configuration-form input[type=password]').inputValue(), '');
	report.checks.legacyModelKeyNotPrefilled = true;
	await page.locator('.model-configuration-form input[type=password]').fill('synthetic-replacement');
	await page.locator('.model-configuration-save-btn').click();
	await page.getByText('Persistent secret storage is required to replace a legacy credential.', { exact: false }).first().waitFor();
	assert.equal(await page.evaluate(() => window.securityFixture.models.getLanguageModelsProviderGroups().find(group => group.name === 'Legacy fixture').settings['Legacy fixture'].apiKey), 'synthetic-model-legacy');
	report.checks.failedCredentialSavePreservesModel = true;
	await page.evaluate(async () => {
		const f = window.securityFixture;
		await f.keys.setApiKey('synthetic-secure-key');
		if (await f.keys.getApiKey() !== 'synthetic-secure-key') { throw new Error('SecretStorage round trip failed'); }
	});
	assert.ok(!(await fs.readFile(path.join(profile, 'User', 'settings.json'), 'utf8')).includes('synthetic-secure-key'));
	report.checks.newCredentialAbsentFromSettings = true;
	report.pass = !report.blocked;
	if (report.blocked) { process.exitCode = 1; }
} catch (error) {
	report.error = error instanceof Error ? error.message : String(error); process.exitCode = 1;
} finally {
	try { await app?.close(); }
	catch { report.pass = false; report.closeError = 'Could not close Electron'; process.exitCode = 1; }
	try { await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
	catch { report.pass = false; report.cleanupError = 'Could not remove the desktop fixture'; process.exitCode = 1; }
	await saveReport('desktop-report.json', report);
}
