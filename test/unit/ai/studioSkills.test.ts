/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../src/vs/base/common/cancellation.js';
import { ExpectedError, isCancellationError } from '../../../src/vs/base/common/errors.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { hash } from '../../../src/vs/base/common/hash.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { ResourceSet } from '../../../src/vs/base/common/map.js';
import { isWindows } from '../../../src/vs/base/common/platform.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { upcastPartial } from '../../../src/vs/base/test/common/mock.js';
import { projectSkillScope, projectSkillVersion, type ProjectSkillsBinding } from '../../../src/vs/platform/ai/common/projectSkillInput.js';
import { IConfigurationService } from '../../../src/vs/platform/configuration/common/configuration.js';
import { IFileService } from '../../../src/vs/platform/files/common/files.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { DiskFileSystemProvider } from '../../../src/vs/platform/files/node/diskFileSystemProvider.js';
import { InstantiationService } from '../../../src/vs/platform/instantiation/common/instantiationService.js';
import { ServiceCollection } from '../../../src/vs/platform/instantiation/common/serviceCollection.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { IWorkspaceContextService, Workspace, WorkspaceFolder } from '../../../src/vs/platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { startProjectSkillReview } from '../../../src/vs/workbench/contrib/aiChat/browser/studioProjectSkills.js';
import { discoverStudioSkills } from '../../../src/vs/workbench/contrib/chat/browser/attachments/studioSkills.js';
import { OmittedState, PromptFileVariableKind, toPromptFileVariableEntry } from '../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { ICustomizationHarnessService } from '../../../src/vs/workbench/contrib/chat/common/customizationHarnessService.js';
import { PromptsType } from '../../../src/vs/workbench/contrib/chat/common/promptSyntax/promptTypes.js';
import { type IChatPromptSlashCommand, IPromptsService, PromptsStorage } from '../../../src/vs/workbench/contrib/chat/common/promptSyntax/service/promptsService.js';
import { IPathService } from '../../../src/vs/workbench/services/path/common/pathService.js';
import { IWorkingCopyService } from '../../../src/vs/workbench/services/workingCopy/common/workingCopyService.js';

suite('Studio skill discovery and complete loading', () => {
	const session = URI.parse('vscode-chat-session://local/test');
	const content = '---\ndescription: Check notes\n---\nA complete workflow.\n';
	let temp: string;
	let store: DisposableStore;
	let instantiation: InstantiationService;
	let a: URI, b: URI, home: URI;
	let commands: IChatPromptSlashCommand[];
	let enabled: boolean, trusted: boolean;
	let locations: Record<string, boolean>;
	let disabled: ResourceSet, dirty: ResourceSet;
	let reads: string[];
	let afterRead: (() => void) | undefined;
	let rules: Record<string, string>;
	let skillsChanged: Emitter<void>;
	let registrations: number;
	const add = async (base: URI, folder: string, options: Partial<IChatPromptSlashCommand> = {}, text: string | Uint8Array = content) => {
		const uri = URI.joinPath(base, folder, 'SKILL.md');
		await mkdir(dirname(uri.fsPath), { recursive: true });
		await writeFile(uri.fsPath, text);
		commands.push({ uri, name: folder.split('/').at(-1)!, type: PromptsType.skill, storage: PromptsStorage.local, userInvocable: true, description: 'Check notes', ...options });
		return uri;
	};
	const discover = (root: URI | 'workspace' | undefined) => instantiation.invokeFunction(discoverStudioSkills, session, root, CancellationToken.None);

	setup(async () => {
		temp = await realpath(await mkdtemp(join(tmpdir(), 'studio-skills-')));
		[a, b, home] = ['甲', '乙', 'home'].map(name => URI.file(join(temp, name)));
		const folders = [a, b].map((uri, index) => new WorkspaceFolder({ uri, index, name: index ? '乙' : '甲' }));
		const workspace = new Workspace('test', folders, false, null, () => isWindows);
		store = new DisposableStore();
		const log = store.add(new NullLogService());
		const files = store.add(new FileService(log));
		store.add(files.registerProvider('file', store.add(new DiskFileSystemProvider(log))));
		commands = [];
		disabled = new ResourceSet();
		dirty = new ResourceSet();
		enabled = trusted = true;
		locations = { '~/my-custom-skills': true };
		reads = [];
		afterRead = undefined;
		rules = {};
		registrations = 0;
		skillsChanged = store.add(new Emitter<void>());
		const read = files.readFile.bind(files);
		files.readFile = async (...args) => {
			reads.push(args[0].fsPath);
			const result = await read(...args);
			afterRead?.();
			return result;
		};
		instantiation = store.add(new InstantiationService(new ServiceCollection(
			[IFileService, files],
			[IWorkspaceContextService, { getWorkspace: () => workspace, getWorkspaceFolder: (uri: URI) => workspace.getFolder(uri) }],
			[IWorkspaceTrustManagementService, { isWorkspaceTrusted: () => trusted }],
			[IConfigurationService, { getValue: (key: string) => key === 'chat.useAgentSkills' ? enabled : locations,
				inspect: () => ({ userLocalValue: rules }), onDidChangeConfiguration: Event.None }],
			[ICustomizationHarnessService, { getSlashCommands: async (resource: URI) => { registrations++; assert.equal(resource, session); return commands; }, onDidChangeSlashCommands: Event.None }],
			[IPromptsService, { getDisabledPromptFiles: () => disabled, onDidChangeSkills: skillsChanged.event }],
			[IWorkingCopyService, { isDirty: (uri: URI) => dirty.has(uri), onDidChangeDirty: Event.None }],
			[IPathService, { userHome: () => home }],
		)));
	});
	teardown(async () => { store.dispose(); await rm(temp, { recursive: true, force: true }); });

	async function history(paths: string[]) {
		const profile = 'profile-1';
		const turn = { repository: 'a'.repeat(64), question: 'b'.repeat(64), session: hash(session.toString()), request: 1 };
		const targets = await Promise.all(paths.map(folder => add(a, folder)));
		const entries = await Promise.all(targets.map(async (uri, source) => {
			const path = paths[source];
			const skill = { name: path.split('/').at(-1)!, source: '甲 · ' + path, mode: 'manual', scope: 'project' } as const;
			const bytes = VSBuffer.fromString(content);
			const entry = { source, skill, identity: hash(uri.toString()), bytes: bytes.byteLength };
			const scope = await projectSkillScope(turn, profile, a, uri, entry);
			return { ...entry, scope, version: await projectSkillVersion(scope, bytes) };
		}));
		const binding: ProjectSkillsBinding = { ...turn, root: hash(a.toString()), entries };
		const variables = targets.map(file => toPromptFileVariableEntry(file, PromptFileVariableKind.PromptFile));
		let revoked = false, invalidations = 0;
		const review = (overrides = {}) => store.add(instantiation.invokeFunction(startProjectSkillReview, {
			root: a, profile, session, binding, variables: () => variables, current: () => !revoked, invalidate: () => invalidations++, ...overrides,
		}));
		return { targets, binding, variables, review, revoke: () => revoked = true, invalidations: () => invalidations };
	}

	test('compares only selected project files on demand, including the original bytes of same-name skills', async () => {
		const { targets, review } = await history(['.agents/skills/review', '.github/skills/review']);
		await add(b, '.github/skills/review');
		await add(home, 'my-custom-skills/review', { storage: PromptsStorage.user });
		await add(a, '.agents/skills/other');
		const check = review();
		assert.equal(check.current(), true);
		assert.equal(registrations, 0);
		assert.deepEqual(reads, []);
		assert.equal(await check.compare(CancellationToken.None), 'same');
		assert.deepEqual(reads, targets.map(t => t.fsPath));
		await writeFile(targets[1].fsPath, content.replace('complete', 'modified'));
		assert.equal(await check.compare(CancellationToken.None), 'different');
		await writeFile(targets[1].fsPath, '\uFEFF' + content);
		assert.equal(await check.compare(CancellationToken.None), 'different');
		await rm(targets[1].fsPath);
		reads.length = 0;
		assert.equal(await check.compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(reads, []);
	});

	test('requires the complete original selection, question, folder and profile before looking up any command', async () => {
		const { binding, variables, review } = await history(['.agents/skills/review', '.github/skills/review']);
		for (const override of [{ profile: 'other' }, { root: b }, { binding: { ...binding, question: 'd'.repeat(64) } },
			{ binding: { ...binding, entries: binding.entries.map((entry, index) => index ? { ...entry, scope: 'e'.repeat(64) } : entry) } }]) {
			assert.equal(await review(override).compare(CancellationToken.None), 'unavailable');
		}
		const check = review();
		const original = variables[1];
		for (const change of [{ isRoot: false }, { automaticallyAdded: true }, { id: variables[0].id },
			{ omittedState: OmittedState.Full }, { value: URI.joinPath(b, '.github/skills/review/SKILL.md') }]) {
			variables[1] = { ...original, ...change };
			assert.equal(await check.compare(CancellationToken.None), 'unavailable');
		}
		assert.equal(registrations, 0);
		assert.deepEqual(reads, []);
	});

	test('never reuses a prior grant or probes a disabled, dirty, untrusted or cancelled source', async () => {
		const { targets, review } = await history(['.agents/skills/review']);
		const check = review();
		for (const key of ['Skill', 'read_file']) {
			for (const rule of ['deny', 'confirm']) {
				rules = { [key]: rule };
				assert.equal(await check.compare(CancellationToken.None), 'unavailable');
			}
		}
		rules = {};
		for (const blocked of [disabled, dirty]) {
			blocked.add(targets[0]);
			assert.equal(await check.compare(CancellationToken.None), 'unavailable');
			blocked.clear();
		}
		trusted = false;
		assert.equal(await check.compare(CancellationToken.None), 'unavailable');
		trusted = true;
		enabled = false;
		assert.equal(await check.compare(CancellationToken.None), 'unavailable');
		enabled = true;
		assert.equal(await check.compare(CancellationToken.Cancelled), 'unavailable');
		assert.equal(registrations, 0);
		assert.deepEqual(reads, []);
	});

	test('a skill becoming automatic-only, unregistered, or a user command cannot reuse its recorded name', async () => {
		const { review } = await history(['.agents/skills/review']);
		const check = review();
		const [original] = commands;
		for (const change of [{ userInvocable: false }, { storage: PromptsStorage.user }, { name: 'renamed' }]) {
			commands[0] = { ...original, ...change };
			assert.equal(await check.compare(CancellationToken.None), 'unavailable');
		}
		commands = [];
		assert.equal(await check.compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(reads, []);
	});

	test('rejects a stale result after the first disk read and never proceeds to the second selection', async () => {
		const { review, revoke, targets } = await history(['.agents/skills/one', '.agents/skills/two']);
		afterRead = revoke;
		assert.equal(await review().compare(CancellationToken.None), 'unavailable');
		assert.deepEqual(reads, [targets[0].fsPath]);
	});

	test('a registry change invalidates the result once without silently reopening the source', async () => {
		const { review, invalidations } = await history(['.agents/skills/review']);
		const check = review();
		assert.equal(await check.compare(CancellationToken.None), 'same');
		skillsChanged.fire();
		skillsChanged.fire();
		assert.equal(invalidations(), 1);
		assert.equal(check.current(), false);
		assert.equal(await check.compare(CancellationToken.None), 'unavailable');
		assert.equal(reads.length, 1);
	});

	test('keeps same-name sources separate, deduplicates by URI, opens only the selected body once', async () => {
		await add(a, '.agents/skills/review');
		const text = content + 'Long line of instructions.\n'.repeat(400);
		const selected = await add(a, '.github/skills/review', {}, text);
		commands.push(commands[0]);
		const result = await discover(a);
		assert.deepEqual(result.map(item => item.source), ['甲 · .agents/skills/review', '甲 · .github/skills/review']);
		assert.deepEqual(reads, []);
		assert.equal(await result[1].load(CancellationToken.None), text);
		assert.deepEqual(reads, [selected.fsPath]);
	});

	test('manual-only, automatic-only, disabled and dirty entries are independent', async () => {
		await add(a, '.agents/skills/manual', { disableModelInvocation: true }, content.replace('description:', 'disable-model-invocation: true\ndescription:'));
		await add(a, '.agents/skills/automatic', { userInvocable: false }, content.replace('description:', 'user-invocable: false\ndescription:'));
		await add(a, '.agents/skills/no-description', { description: '' }, 'Manual instructions');
		dirty.add(await add(a, '.agents/skills/unsaved'));
		disabled.add(await add(a, '.agents/skills/disabled'));
		const result = await discover(a);
		assert.deepEqual(result.map(s => [s.name, s.manual, s.automatic]), [['manual', true, false], ['automatic', false, true], ['no-description', true, false]]);
		assert.deepEqual((await discover('workspace')).map(s => s.name), ['manual', 'no-description']);
		assert.match(await result[0].load(CancellationToken.None), /disable-model-invocation: true/);
		assert.match(await result[1].load(CancellationToken.None), /user-invocable: false/);
		enabled = false;
		assert.deepEqual(await discover(a), []);
		await assert.rejects(result[0].load(CancellationToken.None), ExpectedError);
	});

	test('verifies workspace, home, extension and plugin origin instead of trusting a claimed storage type', async () => {
		await add(a, '.agents/skills/first');
		await add(b, '.agents/skills/second');
		await add(home, 'my-custom-skills/personal', { storage: PromptsStorage.user });
		await add(home, '.agents/skills/foreign');
		await add(a, '.agents/skills/spoof', { storage: PromptsStorage.user });
		const pluginUri = URI.joinPath(home, 'plugins/notes');
		await add(pluginUri, 'skills/plugin', { storage: PromptsStorage.plugin, pluginUri });
		await add(home, 'plugins/other/skills/wrong', { storage: PromptsStorage.plugin, pluginUri });
		const extensionLocation = URI.joinPath(home, 'extensions/notes');
		type Extension = NonNullable<IChatPromptSlashCommand['extension']>;
		const extension = upcastPartial<Extension>({ extensionLocation, identifier: upcastPartial<Extension['identifier']>({ value: 'fixture.notes' }) });
		await add(extensionLocation, 'skills/read', { storage: PromptsStorage.extension, extension });
		await add(home, 'extensions/no-attribution', { storage: PromptsStorage.extension });
		await add(home, 'extensions/unrelated', { storage: PromptsStorage.extension, extension });
		assert.deepEqual((await discover(a)).map(item => item.scope), ['project', 'user', 'plugin', 'extension']);
		const external = await discover(undefined);
		assert.deepEqual(external.map(item => item.scope), ['user', 'plugin', 'extension']);
		for (const skill of external) {
			assert.ok(!skill.source.includes(temp));
			assert.equal(await skill.load(CancellationToken.None), content);
		}
		assert.deepEqual((await discover('workspace')).map(item => item.name), ['first', 'second', 'personal', 'plugin', 'read']);
		trusted = false;
		assert.deepEqual(await discover('workspace'), []);
	});

	test('rechecks matching registration, selected version and metadata, never routing a stale choice to its namesake', async () => {
		const target = await add(a, '.agents/skills/review');
		await add(a, '.github/skills/review');
		const [choice] = await discover(a);
		const previous = commands.shift()!;
		await assert.rejects(choice.load(CancellationToken.None), ExpectedError);
		commands.unshift({ ...previous, disableModelInvocation: true });
		await assert.rejects(choice.load(CancellationToken.None), ExpectedError);
		commands[0] = previous;
		await writeFile(target.fsPath, content + 'Changed on disk.');
		await assert.rejects(choice.load(CancellationToken.None), ExpectedError);
		assert.deepEqual(reads, []);
	});

	test('removing a source folder invalidates the available action even if the slash cache remains unchanged', async () => {
		await add(a, '.agents/skills/check');
		const [choice] = await discover(a);
		locations['.agents/skills'] = false;
		assert.deepEqual(await discover(a), []);
		await assert.rejects(choice.load(CancellationToken.None), ExpectedError);
		assert.deepEqual(reads, []);
	});

	test('discard a result if cancelled, disabled or dirtied while reading', async () => {
		const target = await add(a, '.agents/skills/check');
		const [choice] = await discover(a);
		const cancel = store.add(new CancellationTokenSource());
		afterRead = () => cancel.cancel();
		await assert.rejects(choice.load(cancel.token), isCancellationError);
		afterRead = () => disabled.add(target);
		await assert.rejects(choice.load(CancellationToken.None), ExpectedError);
		disabled.clear();
		afterRead = () => dirty.add(target);
		await assert.rejects(choice.load(CancellationToken.None), ExpectedError);
		dirty.clear();
		afterRead = () => { trusted = false; };
		await assert.rejects(choice.load(CancellationToken.None), ExpectedError);
	});

	test('oversize, malformed, empty and mismatched invocation metadata never load partially', async () => {
		await add(a, '.agents/skills/large', {}, 'x'.repeat(65537));
		await add(a, '.agents/skills/malformed', {}, new Uint8Array([0xff]));
		await add(a, '.agents/skills/empty', {}, '---\ndescription: Check notes\n---\n');
		await add(a, '.agents/skills/stale', {}, content.replace('description:', 'disable-model-invocation: true\ndescription:'));
		const choices = await discover(a);
		assert.equal(choices.length, 4);
		for (const item of choices) {
			await assert.rejects(item.load(CancellationToken.None), error => error instanceof ExpectedError && !error.message.includes(temp));
		}
		assert.equal(reads.length, 3);
	});

	test('rejects links outside a project even if the registry points at an in-project name', async function () {
		if (isWindows) { this.skip(); }
		const file = await add(b, '.agents/skills/check');
		const root = URI.joinPath(a, '.agents/skills');
		await mkdir(root.fsPath, { recursive: true });
		await symlink(dirname(file.fsPath), URI.joinPath(root, 'linked').fsPath);
		commands.push({ ...commands[0], uri: URI.joinPath(root, 'linked/SKILL.md') });
		assert.deepEqual(await discover(a), []);
		assert.deepEqual(reads, []);
	});
});
