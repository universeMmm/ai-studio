/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../src/vs/base/common/buffer.js';
import { Emitter, Event } from '../../../src/vs/base/common/event.js';
import { DisposableStore } from '../../../src/vs/base/common/lifecycle.js';
import { env } from '../../../src/vs/base/common/process.js';
import { URI } from '../../../src/vs/base/common/uri.js';
import { generateUuid } from '../../../src/vs/base/common/uuid.js';
import { AgentExecution } from '../../../src/vs/platform/ai/common/agentExecution.js';
import { projectConfigPath } from '../../../src/vs/platform/ai/common/projectConfiguration.js';
import { toolPermissionsSetting } from '../../../src/vs/platform/ai/common/toolPermissions.js';
import { FileService } from '../../../src/vs/platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from '../../../src/vs/platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../src/vs/platform/log/common/log.js';
import { StudioBackgroundTaskService } from '../../../src/vs/workbench/contrib/aiChat/browser/studioBackgroundTaskService.js';

function check(condition, message) {
	if (!condition) { throw new Error(message); }
}

// Exercise the real owner, registry, execution control and restart path. The
// delegate stops at the boundary where a model would otherwise be called.
export async function checkBackgroundPersonalRule() {
	const lifetime = new DisposableStore();
	const previous = env.HOME;
	try {
		env.HOME = '/fixture-home';
		const log = lifetime.add(new NullLogService());
		const files = lifetime.add(new FileService(log));
		lifetime.add(files.registerProvider('file', lifetime.add(new InMemoryFileSystemProvider())));
		const root = URI.file('/fixture-project');
		const folder = { name: 'fixture', uri: root };
		const personal = URI.file(env.HOME + '/.ai-studio/AGENT.md');
		await files.writeFile(personal, VSBuffer.fromString('FRESH_PERSONAL_RULE'));
		await files.writeFile(URI.joinPath(root, 'AGENTS.md'), VSBuffer.fromString('PROJECT_RULE'));
		let homeLookups = 0;
		let reads = 0;
		files.realpath = async uri => {
			if (uri.path.startsWith(env.HOME)) { homeLookups++; }
			return uri;
		};
		const read = files.readFile.bind(files);
		files.readFile = (uri, ...args) => {
			if (uri.path === personal.path) { reads++; }
			return read(uri, ...args);
		};
		const changes = lifetime.add(new Emitter());
		let rule = 'allow';
		const setRule = value => {
			rule = value;
			changes.fire({ affectsConfiguration: key => key === toolPermissionsSetting });
		};
		const sessionResource = URI.parse('local-chat://fixture/background');
		const model = {
			sessionResource, onDidChange: Event.None,
			getRequests: () => [{ id: 'request', shouldBeBlocked: { get: () => false } }],
		};
		const connection = {};
		const workers = new Map();
		const snapshots = [];
		const service = lifetime.add(new StudioBackgroundTaskService(
			{ getObject: () => undefined, store: (_, data) => snapshots.push(JSON.stringify(data)) },
			{ currentProfile: { id: 'fixture' }, onDidChangeCurrentProfile: Event.None },
			{ getWorkspace: () => ({ id: 'fixture', folders: [folder] }), getWorkspaceFolder: () => folder, onDidChangeWorkspaceFolders: Event.None },
			{ isWorkspaceTrusted: () => true, onDidChangeTrust: Event.None },
			{ inspect: key => key === toolPermissionsSetting ? { userLocalValue: { read_file: rule } } : {}, onDidChangeConfiguration: changes.event },
			{ getSession: () => model, onDidDisposeSession: Event.None, acquireExistingSession: () => ({ dispose() {} }) },
			{ lastFocusedWidget: { viewModel: { sessionResource } } }, files, log,
			{ connection, connectionState: 'configured', currentModelId: 'fixture', currentProviderId: 'openai', onDidChangeConnectionState: Event.None },
			{ getLanguageModelsProviderGroups: () => [] },
			{ execute: ([job], { signal, control }) => {
				const { promise, resolve } = Promise.withResolvers();
				workers.set(job.delegationId, { control, signal, finish: () => resolve([{ status: 'completed', text: 'ok', toolCalls: 0 }]) });
				return promise;
			} },
			{}, {}, { beginTurn: () => ({}) },
		));
		const sessionId = sessionResource.toString();
		const control = new AgentExecution(sessionId, 'request', () => {});
		const tools = service.bind({ sessionId, requestId: 'request', control, connection, signal: new AbortController().signal, project: { trusted: true, root } });
		const start = () => tools.start({
			delegationId: generateUuid(), run_in_background: true, mode: 'default', subagent_type: 'Explore', description: 'Check the project',
		});
		const settle = async (task, expected) => {
			workers.get(task.id).finish();
			const result = await tools.query(task.id, 'wait', 1000);
			check(result.status === expected, 'Unexpected background result ' + result.status);
		};
		control.setProjectInstructions('INHERITED_PERSONAL_RULE', 'global');
		const inherited = start();
		control.setProjectInstructions('PROJECT_RULE');
		const ordinary = start();
		await Promise.resolve();
		const first = workers.get(inherited.id);
		const second = workers.get(ordinary.id);
		check(first.control.hasPersonalRule && first.control.projectInstructions === 'INHERITED_PERSONAL_RULE', 'Missing inherited rule');
		check(!second.control.hasPersonalRule && second.control.projectInstructions === 'PROJECT_RULE', 'Inherited stale provenance');
		setRule('deny');
		check(first.signal.aborted && first.control.interruptSignal.aborted, 'Personal worker still running after denial');
		check(!second.signal.aborted && !second.control.interruptSignal.aborted, 'Denial stopped an unrelated worker');
		await settle(inherited, 'cancelled');
		await settle(ordinary, 'completed');
		control.setProjectInstructions('INHERITED_PERSONAL_RULE', 'global');
		let denied = false;
		try { start(); } catch { denied = true; }
		check(denied && workers.size === 2, 'Forwarded inherited rule after denial');

		const retry = await service.restart(inherited);
		const clean = workers.get(retry.id).control;
		check(!reads && !homeLookups && !clean.hasPersonalRule && clean.projectInstructions.includes('PROJECT_RULE')
			&& !clean.projectInstructions.includes('PERSONAL_RULE'), 'Denied restart accessed or forwarded a personal rule');
		await settle(retry, 'completed');
		setRule('allow');
		const config = URI.joinPath(root, projectConfigPath);
		await files.writeFile(config, VSBuffer.fromString('{"version":1,"disabledTools":["read_file"]}'));
		const restricted = await service.restart(inherited);
		const scoped = workers.get(restricted.id).control;
		check(!reads && !homeLookups && !scoped.hasPersonalRule && !scoped.permits('read_file')
			&& !scoped.projectInstructions.includes('PERSONAL_RULE'), 'Restart ignored project restrictions');
		await settle(restricted, 'completed');
		await files.del(config);
		const allowed = await service.restart(inherited);
		const fresh = workers.get(allowed.id).control;
		check(reads === 1 && fresh.hasPersonalRule && fresh.projectInstructions.includes('FRESH_PERSONAL_RULE')
			&& !fresh.projectInstructions.includes('INHERITED_PERSONAL_RULE'), 'Restart failed to use current instructions');
		setRule('confirm');
		check(fresh.interruptSignal.aborted, 'Automatic forwarding continued after permission changed to confirm');
		await settle(allowed, 'cancelled');
		check(snapshots.length && snapshots.every(text => !text.includes('PERSONAL_RULE')), 'Personal instructions in persisted task');
		check(!changes.hasListeners(), 'Permission listener survived worker completion');
		return {
			source: 'in-memory', inherited: 'cancelled', ordinary: 'completed', confirmation: 'cancelled',
			deniedRestartReads: 0, projectDisabledRestartReads: 0, allowedRestartReads: reads,
		};
	} finally {
		lifetime.dispose();
		if (previous === undefined) { delete env.HOME; }
		else { env.HOME = previous; }
	}
}
