/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { hash } from '../../../../base/common/hash.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { isWindows } from '../../../../base/common/platform.js';
import { extUri, extUriIgnorePathCase } from '../../../../base/common/resources.js';
import type { URI } from '../../../../base/common/uri.js';
import { inProject } from '../../../../platform/ai/common/projectRules.js';
import { projectSkillScope, projectSkillVersion, type ProjectSkillsBinding } from '../../../../platform/ai/common/projectSkillInput.js';
import { getToolRule, toolPermissionsSetting } from '../../../../platform/ai/common/toolPermissions.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { discoverStudioSkills } from '../../chat/browser/attachments/studioSkills.js';
import type { IChatRequestVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import { ICustomizationHarnessService } from '../../chat/common/customizationHarnessService.js';
import { PromptsConfig } from '../../chat/common/promptSyntax/config/config.js';
import { PromptsType } from '../../chat/common/promptSyntax/promptTypes.js';
import { IPromptsService } from '../../chat/common/promptSyntax/service/promptsService.js';
import { takeStudioAttachment } from './studioAttachments.js';

const paths = isWindows ? extUriIgnorePathCase : extUri;

interface SkillReviewSource {
	readonly root: URI;
	readonly profile: string;
	readonly session: URI;
	readonly binding: ProjectSkillsBinding;
	variables(): readonly IChatRequestVariableEntry[];
	current(): boolean;
	invalidate(): void;
}

// Resolve from the original manual selections only. Short identities select
// candidates, never grant a read. Check the complete scoped digests below.
function selectedFiles({ variables, root, binding }: SkillReviewSource): URI[] {
	const seen = new Set<string>();
	const selected = new Map<number, URI>();
	for (const entry of variables()) {
		const attachment = takeStudioAttachment(entry, seen);
		if (!attachment?.skill || attachment.omitted || !inProject(attachment.skill, root, [])) { continue; }
		const uri = attachment.skill;
		const id = hash(uri.toString());
		if (selected.has(id) && selected.get(id)!.toString() !== uri.toString()) { return []; }
		selected.set(id, uri);
	}
	return binding.entries.flatMap(entry => selected.get(entry.identity) ?? []);
}

/** Created by the explicit comparison action. A history record cannot add a
 * command to the current registry, invoke a skill, or authorize its body. */
export function startProjectSkillReview(accessor: ServicesAccessor, source: SkillReviewSource) {
	const { binding, root, session, profile } = source;
	const files = accessor.get(IFileService);
	const provider = files.getProvider('file');
	const copies = accessor.get(IWorkingCopyService);
	const trust = accessor.get(IWorkspaceTrustManagementService);
	const configuration = accessor.get(IConfigurationService);
	const prompts = accessor.get(IPromptsService);
	const harness = accessor.get(ICustomizationHarnessService);
	const instantiation = accessor.get(IInstantiationService);
	const lifetime = new DisposableStore();
	const targets = selectedFiles(source);
	const selected = new Set(targets.map(uri => uri.toString()));
	const current = () => {
		try {
			if (lifetime.isDisposed || !provider || files.getProvider('file') !== provider || !source.current()
				|| !profile || !trust.isWorkspaceTrusted() || hash(root.toString()) !== binding.root
				|| !selected.size || selected.size !== binding.entries.length || configuration.getValue(PromptsConfig.USE_AGENT_SKILLS) !== true) { return false; }
			for (const name of ['read_file', 'Skill']) {
				const rule = getToolRule(configuration, name);
				if (rule && rule !== 'allow') { return false; }
			}
			const live = selectedFiles(source);
			const disabled = prompts.getDisabledPromptFiles(PromptsType.skill);
			return targets.every((uri, i) => uri.toString() === live[i]?.toString() && !disabled.has(uri) && !copies.isDirty(uri));
		} catch { return false; }
	};
	const invalidate = () => {
		if (lifetime.isDisposed) { return; }
		lifetime.dispose();
		source.invalidate();
	};
	const affects = (uri: URI) => targets.some(target => paths.isEqualOrParent(target, uri));
	lifetime.add(configuration.onDidChangeConfiguration(event => {
		if ([PromptsConfig.USE_AGENT_SKILLS, PromptsConfig.SKILLS_LOCATION_KEY, toolPermissionsSetting].some(key => event.affectsConfiguration(key))) { invalidate(); }
	}));
	lifetime.add(files.onDidChangeFileSystemProviderRegistrations(event => {
		if (event.scheme === 'file') { invalidate(); }
	}));
	lifetime.add(files.onDidRunOperation(event => {
		if (affects(event.resource) || event.target && affects(event.target.resource)) { invalidate(); }
	}));
	lifetime.add(files.onDidFilesChange(event => {
		if (targets.some(target => event.affects(target))) { invalidate(); }
	}));
	lifetime.add(copies.onDidChangeDirty(copy => { if (affects(copy.resource)) { invalidate(); } }));
	lifetime.add(prompts.onDidChangeSkills(invalidate));
	lifetime.add(harness.onDidChangeSlashCommands(invalidate));

	const compare = async (token: CancellationToken): Promise<'same' | 'different' | 'unavailable'> => {
		const allowed = () => !token.isCancellationRequested && current();
		try {
			if (!allowed()) { return 'unavailable'; }
			for (const [index, entry] of binding.entries.entries()) {
				if (await projectSkillScope(binding, profile, root, targets[index], entry) !== entry.scope || !allowed()) { return 'unavailable'; }
			}
			const catalog = await instantiation.invokeFunction(discoverStudioSkills, session, root, token, { selected, current: allowed });
			if (!allowed() || catalog.length !== targets.length) { return 'unavailable'; }
			const skills = new Map(catalog.map(item => [item.uri.toString(), item]));
			for (const [index, entry] of binding.entries.entries()) {
				const item = skills.get(targets[index].toString());
				if (!item?.manual || item.scope !== 'project' || item.source !== entry.skill.source || item.name !== entry.skill.name) { return 'unavailable'; }
				let digest: Promise<string> | undefined;
				await item.load(token, (base, raw) => {
					if (base.toString() === root.toString() && allowed()) { digest = projectSkillVersion(entry.scope, raw); }
				});
				if (!digest) { return 'unavailable'; }
				const version = await digest;
				if (!allowed()) { return 'unavailable'; }
				if (version !== entry.version) { return 'different'; }
			}
			return 'same';
		} catch { return 'unavailable'; }
	};
	return { compare, current, dispose: () => lifetime.dispose() };
}
