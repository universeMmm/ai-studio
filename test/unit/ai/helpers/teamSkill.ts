/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CancellationToken } from '../../../../src/vs/base/common/cancellation.js';
import { Event } from '../../../../src/vs/base/common/event.js';
import type { DisposableStore } from '../../../../src/vs/base/common/lifecycle.js';
import { ResourceSet } from '../../../../src/vs/base/common/map.js';
import { URI } from '../../../../src/vs/base/common/uri.js';
import type { InputRecord } from '../../../../src/vs/platform/ai/common/inputRecord.js';
import { projectSkillsBinding } from '../../../../src/vs/platform/ai/common/startReview.js';
import { IConfigurationService } from '../../../../src/vs/platform/configuration/common/configuration.js';
import { IFileService } from '../../../../src/vs/platform/files/common/files.js';
import { InstantiationService } from '../../../../src/vs/platform/instantiation/common/instantiationService.js';
import { ServiceCollection } from '../../../../src/vs/platform/instantiation/common/serviceCollection.js';
import { IWorkspaceContextService, WorkspaceFolder } from '../../../../src/vs/platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../src/vs/platform/workspace/common/workspaceTrust.js';
import { startProjectSkillReview } from '../../../../src/vs/workbench/contrib/aiChat/browser/studioProjectSkills.js';
import { discoverStudioSkills } from '../../../../src/vs/workbench/contrib/chat/browser/attachments/studioSkills.js';
import { PromptFileVariableKind, toPromptFileVariableEntry } from '../../../../src/vs/workbench/contrib/chat/common/attachments/chatVariableEntries.js';
import { ICustomizationHarnessService } from '../../../../src/vs/workbench/contrib/chat/common/customizationHarnessService.js';
import { PromptsType } from '../../../../src/vs/workbench/contrib/chat/common/promptSyntax/promptTypes.js';
import { IPromptsService, PromptsStorage } from '../../../../src/vs/workbench/contrib/chat/common/promptSyntax/service/promptsService.js';
import { IPathService } from '../../../../src/vs/workbench/services/path/common/pathService.js';
import { IWorkingCopyService } from '../../../../src/vs/workbench/services/workingCopy/common/workingCopyService.js';
import type { createTeamLoopback } from './teamLoopback.js';

export const skillResearch = ['nested git openai skill', 'nested git anthropic skill'] as const;
export type SkillResearch = typeof skillResearch[number];

export function isSkillResearch(scenario: string): scenario is SkillResearch {
	return skillResearch.some(name => name === scenario);
}

/** The selected model coordinates and takes one assignment. Its private
 * workflow belongs to its chat requests even though the provider is shared. */
export async function prepareTeamSkill(root: URI, session: URI, files: IFileService, configuration: IConfigurationService, store: DisposableStore) {
	const relative = '.agents/skills/format/SKILL.md';
	const uri = URI.joinPath(root, relative);
	const marker = 'PRIVATE_WORKFLOW_CHAT_ONLY';
	const source = '\uFEFF---\ndescription: Format a report\ndisable-model-invocation: true\n---\n' + marker + '\n';
	await mkdir(dirname(uri.fsPath), { recursive: true });
	await writeFile(uri.fsPath, source, { flag: 'wx' });
	const folder = new WorkspaceFolder({ uri: root, name: 'login', index: 0 });
	const commands = [{ name: 'format', type: PromptsType.skill, storage: PromptsStorage.local, uri, description: 'Format a report', userInvocable: true, disableModelInvocation: true }];
	const disabled = new ResourceSet();
	const instantiation = store.add(new InstantiationService(new ServiceCollection(
		[IFileService, files], [IConfigurationService, configuration],
		[IWorkspaceContextService, { getWorkspace: () => ({ id: 'team-fixture', folders: [folder] }), getWorkspaceFolder: () => folder }],
		[IWorkspaceTrustManagementService, { isWorkspaceTrusted: () => true }],
		[IWorkingCopyService, { isDirty: () => false, onDidChangeDirty: Event.None }],
		[ICustomizationHarnessService, { getSlashCommands: async () => commands, onDidChangeSlashCommands: Event.None }],
		[IPromptsService, { getDisabledPromptFiles: () => disabled, onDidChangeSkills: Event.None }],
		[IPathService, { userHome: () => URI.joinPath(root, '..') }],
	)));
	const available = await instantiation.invokeFunction(discoverStudioSkills, session, root, CancellationToken.None);
	assert.equal(available.length, 1);
	const assignment = toPromptFileVariableEntry(uri, PromptFileVariableKind.PromptFile);
	const verify = async (record: InputRecord, requests: Awaited<ReturnType<typeof createTeamLoopback>>['requests'], archive: string) => {
		const binding = projectSkillsBinding(record);
		assert.ok(binding, JSON.stringify({ question: !!record.question, proof: !!record.projectSkills, sources: record.sources.map(item => item.kind),
			main: record.attempts.filter(item => !item.memberTask).map(item => item.scope?.sources) }));
		assert.equal(binding.entries.length, 1);
		const [entry] = binding.entries;
		assert.equal(entry.skill.mode, 'manual');
		assert.equal(archive.includes(marker), false);
		assert.equal(JSON.stringify(record).includes(marker), false);
		assert.equal(requests.length, 10);
		const coordinator = [requests[0], requests.at(-1)!];
		for (const original of coordinator) {
			assert.equal(JSON.stringify(original.body).split(marker).length, 2);
		}
		const workers = requests.slice(1, -1);
		assert.equal(workers.filter(r => r.model === coordinator[0].model).length, 4);
		for (const worker of workers) {
			assert.equal(JSON.stringify(worker.body).includes(marker), false);
			assert.doesNotMatch(JSON.stringify(worker.body.tools), /"name":"Skill"/);
		}
		for (const attempt of record.attempts) {
			assert.equal(attempt.scope?.sources[entry.source], attempt.memberTask ? 'unknown' : 'included');
		}
		const review = store.add(instantiation.invokeFunction(startProjectSkillReview, {
			binding, root, profile: 'PRIVATE_PROFILE', session, variables: () => [assignment], current: () => true,
			invalidate: () => assert.fail('Unexpected source mutation'),
		}));
		assert.equal(await review.compare(CancellationToken.None), 'same');
		disabled.add(uri);
		assert.equal(await review.compare(CancellationToken.None), 'unavailable');
		assert.equal(requests.length, 10);
	};
	return { relative, skills: [{ ...available[0], selected: true }], verify };
}
