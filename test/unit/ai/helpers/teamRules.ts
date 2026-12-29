/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { VSBuffer } from '../../../../src/vs/base/common/buffer.js';
import type { DisposableStore } from '../../../../src/vs/base/common/lifecycle.js';
import { env } from '../../../../src/vs/base/common/process.js';
import { URI } from '../../../../src/vs/base/common/uri.js';
import { AIContextService } from '../../../../src/vs/platform/ai/browser/aiContextService.js';
import type { InputRecord } from '../../../../src/vs/platform/ai/common/inputRecord.js';
import { UserMemoryStore } from '../../../../src/vs/platform/ai/common/userMemoryStore.js';
import type { ILogService } from '../../../../src/vs/platform/log/common/log.js';
import type { IWorkspaceContextService } from '../../../../src/vs/platform/workspace/common/workspace.js';
import type { createTeamLoopback } from './teamLoopback.js';
import { MockFileService } from './testMocks.js';

export const teamRuleCases = [
	'nested rules empty', 'nested rules global', 'nested rules project', 'nested rules session',
	'nested rules both', 'nested rules global session', 'nested rules project session', 'nested rules all',
	'nested rules denied', 'nested rules denied session',
	'nested rules chat openai', 'nested rules chat anthropic'
] as const;

export function teamRuleCase(scenario: string) {
	return teamRuleCases.find(name => name === scenario);
}

/** The production context builder runs against memory-only files. Neither
 * the native project fixture nor the user's home is a provider here. */
export async function prepareTeamRules(scenario: typeof teamRuleCases[number], root: URI,
	workspace: IWorkspaceContextService, log: ILogService, store: DisposableStore) {
	const files = store.add(new MockFileService(log));
	const home = URI.file((env.HOME || env.USERPROFILE)!);
	const global = URI.joinPath(home, '.ai-studio/AGENT.md');
	const project = URI.joinPath(root, 'AGENT.md');
	const legacy = URI.joinPath(home, '.ai-studio/CLAUDE.md');
	const defaults = 'PRIVATE_GLOBAL_STYLE';
	const local = 'PRIVATE_PROJECT_STYLE';
	const empty = scenario === 'nested rules empty';
	const denied = scenario.startsWith('nested rules denied');
	const onlySession = scenario === 'nested rules session';
	const sessionRules = scenario.endsWith(' session') || scenario === 'nested rules all' ? '- PRIVATE_SESSION_STYLE' : '';
	const hasGlobal = !empty && !onlySession && !denied && !scenario.startsWith('nested rules project');
	const hasProject = !empty && !onlySession && !scenario.startsWith('nested rules global');
	await files.writeFile(global, VSBuffer.fromString(hasGlobal || denied ? defaults : ' '));
	await files.writeFile(legacy, VSBuffer.fromString('OBSOLETE_GLOBAL_STYLE'));
	if (hasProject) { await files.writeFile(project, VSBuffer.fromString(local)); }
	const reads: string[] = [];
	const read = files.readFile.bind(files);
	files.readFile = async (uri, ...args) => {
		const result = await read(uri, ...args);
		reads.push(uri.toString());
		return result;
	};
	const context = store.add(new AIContextService({ _serviceBrand: undefined, readActiveEditor: () => undefined },
		files, log, workspace, new UserMemoryStore(files, log)));
	const verify = (record: InputRecord, requests: Awaited<ReturnType<typeof createTeamLoopback>>['requests'], activeSession = sessionRules) => {
		const scope = activeSession ? hasGlobal ? hasProject ? 'all' : 'globalSession' : hasProject ? 'projectSession' : 'session'
			: hasGlobal ? hasProject ? 'both' : 'global' : hasProject ? 'project' : undefined;
		assert.equal(requests.length, 10);
		assert.equal(reads.filter(uri => uri === global.toString()).length, denied ? 0 : 1);
		assert.equal(reads.filter(uri => uri === project.toString()).length, Number(hasProject));
		assert.equal(reads.includes(legacy.toString()), false);
		reads.length = 0;
		assert.equal(record.sources.filter(item => item.globalRule).length, Number(hasGlobal));
		assert.equal(record.sources.filter(item => item.sessionRule).length, Number(!!activeSession));
		assert.doesNotMatch(JSON.stringify(record), /AGENT\.md|GLOBAL_STYLE|PROJECT_STYLE|SESSION_STYLE|\.ai-studio/);
		for (const request of requests) {
			const messages = request.body.messages;
			assert.ok(Array.isArray(messages));
			const system = request.provider === 'openai' ? messages.filter(item => item.role === 'system').map(item => item.content).join('\n')
				: Array.isArray(request.body.system) ? request.body.system.map(item => item.text).join('\n') : '';
			assert.equal(system.split(defaults).length - 1, Number(hasGlobal));
			assert.equal(system.split(local).length - 1, Number(hasProject));
			assert.equal(system.split('PRIVATE_SESSION_STYLE').length - 1, Number(!!activeSession));
			if (activeSession) { assert.ok(system.includes(activeSession.trim())); }
			assert.equal(system.split('## Rule priority').length - 1, Number(!empty));
			if (hasGlobal && hasProject) { assert.ok(system.indexOf(defaults) < system.indexOf(local)); }
			assert.doesNotMatch(JSON.stringify(request.body), /OBSOLETE_GLOBAL_STYLE/);
			assert.doesNotMatch(JSON.stringify(messages.filter(item => item.role !== 'system')), /GLOBAL_STYLE|PROJECT_STYLE|SESSION_STYLE/);
		}
		for (const item of record.attempts) {
			assert.deepEqual(item.memberRules, item.memberTask && scope ? { scope, state: 'included' } : undefined);
		}
	};
	return { context, verify, sessionRules };
}
