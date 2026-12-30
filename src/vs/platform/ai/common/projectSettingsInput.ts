/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import type { URI } from '../../../base/common/uri.js';
import type { InputRecord } from './inputRecord.js';
import { projectConfigDigest } from './projectTemplateInput.js';

/** Project choices influence the request without adding a prompt fragment.
 * Do not invent an attachment or store a route, a tool list or a raw digest. */
export interface ProjectSettingsReceipt {
	readonly v: 1;
	readonly attempt: number;
	readonly root: number;
	readonly present: boolean;
	readonly scope: string;
	readonly version: string;
}

export interface ProjectSettingsBinding {
	readonly repository: string;
	readonly question: string;
	readonly root: number;
	readonly present: boolean;
	readonly scope: string;
	readonly version: string;
}

export function projectSettingsScope(repository: string, question: string, root: URI, present: boolean): Promise<string> {
	return projectConfigDigest(VSBuffer.fromString(JSON.stringify(['studio-project-settings-v1', repository, question, root.toString(), present])));
}

export function projectSettingsVersion(scope: string, digest: string | null): Promise<string> {
	return projectConfigDigest(VSBuffer.fromString(JSON.stringify(['studio-project-settings-file-v1', scope, digest])));
}

export async function prepareProjectSettings(repository: string, question: string, root: URI, digest: string | null) {
	const present = digest !== null;
	const scope = await projectSettingsScope(repository, question, root, present);
	return { present, scope, version: await projectSettingsVersion(scope, digest) };
}

export function validProjectSettings(receipt: ProjectSettingsReceipt, record: InputRecord): boolean {
	if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).length !== 6
		|| !['v', 'attempt', 'root', 'present', 'scope', 'version'].every(field => Object.hasOwn(receipt, field))
		|| receipt.v !== 1 || !record.question || receipt.attempt !== record.question.attempt || !Number.isSafeInteger(receipt.root)
		|| ![receipt.scope, receipt.version].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
		|| record.retryOf !== undefined || record.projectTemplate || receipt.present !== (record.project?.version === 1)
		|| (record.project && (!receipt.present || record.project.root !== receipt.root))
		|| (record.localRules?.v === 2 && record.localRules.root !== receipt.root)
		|| (record.personalRule && record.personalRule.root !== receipt.root)
		|| record.sources.some(item => item.kind === 'rules' && item.root !== undefined && item.root !== receipt.root)) { return false; }
	const attempt = record.attempts.find(item => item.sequence === receipt.attempt);
	return !!attempt?.scope && attempt.purpose === 'chat' && attempt.delegate === undefined && attempt.provider !== 'extension';
}
