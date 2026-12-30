/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { BuiltInToolName } from './aiTypes.js';

export interface ToolClassification {
	readonly capability: 'read' | 'write' | 'execute' | 'network' | 'interact' | 'untrusted';
	readonly scope: 'workspace' | 'task' | 'memory' | 'skill' | 'agent' | 'session' | 'web' | 'external' | 'unknown';
	readonly fileOperation?: 'create' | 'overwrite' | 'edit' | 'delete' | 'unverified';
}

interface Registration extends Pick<ToolClassification, 'capability' | 'scope'> {
	readonly parallelRead?: true;
	readonly readOnly?: true;
	readonly inPlan?: true;
}

const localRead = (scope: 'workspace' | 'task' | 'memory'): Registration =>
	({ capability: 'read', scope, parallelRead: true, readOnly: true, inPlan: true });
const webRead: Registration = { capability: 'network', scope: 'web', parallelRead: true, inPlan: true };
const fileWrite: Registration = { capability: 'write', scope: 'workspace' };
const externalTool: Registration = { capability: 'untrusted', scope: 'external' };
const unknownTool: Registration = { capability: 'untrusted', scope: 'unknown' };

// Keep authorization metadata out of provider schemas. New tools are exclusive
// and unavailable in restricted modes until their privileges are specified.
const registrations: Record<BuiltInToolName, Registration> & Record<string, Registration> = {
	read_file: localRead('workspace'),
	write_file: fileWrite,
	edit_file: fileWrite,
	delete_file: fileWrite,
	NotebookRead: localRead('workspace'),
	NotebookEdit: fileWrite,
	search_content: localRead('workspace'),
	search_files: localRead('workspace'),
	search_pattern: localRead('workspace'),
	run_command: { capability: 'execute', scope: 'workspace' },
	list_directory: localRead('workspace'),
	read_lints: localRead('workspace'),
	web_fetch: webRead,
	web_search: webRead,
	Agent: { capability: 'execute', scope: 'agent' },
	BackgroundTask: { capability: 'write', scope: 'agent' },
	TaskCreate: { capability: 'write', scope: 'task' },
	TaskUpdate: { capability: 'write', scope: 'task' },
	TaskList: localRead('task'),
	TaskGet: localRead('task'),
	SendMessage: { capability: 'write', scope: 'agent' },
	LocalMemoryRecall: localRead('memory'),
	Skill: { capability: 'read', scope: 'skill' },
	ProposeProjectMemory: { capability: 'interact', scope: 'memory' },
	AskUserQuestion: { capability: 'interact', scope: 'session', readOnly: true, inPlan: true },
	EnterPlanMode: { capability: 'write', scope: 'session' },
	ExitPlanMode: { capability: 'interact', scope: 'session', inPlan: true },
};

/** Keep settings completion aligned with both built-in and delegated tools. */
export const registeredToolNames: readonly string[] = Object.freeze(Object.keys(registrations));

/** Supplied by the host registry and filesystem only. Never use model arguments or server hints. */
interface ToolEvidence {
	readonly external?: boolean;
	readonly verifiedExistence?: 'present' | 'absent';
}

function registration(name: string, evidence?: ToolEvidence): Registration {
	if (evidence?.external) { return externalTool; }
	return Object.hasOwn(registrations, name) ? registrations[name] : unknownTool;
}

export function isParallelRead(name: string, evidence?: ToolEvidence): boolean {
	return registration(name, evidence).parallelRead === true;
}

export function allowedInReadOnly(name: string, evidence?: ToolEvidence): boolean {
	return registration(name, evidence).readOnly === true;
}

export function allowedInPlan(name: string, evidence?: ToolEvidence): boolean {
	return registration(name, evidence).inPlan === true;
}

export function classifyTool(name: string, evidence?: ToolEvidence): ToolClassification {
	const { capability, scope } = registration(name, evidence);
	if (capability !== 'write' || scope !== 'workspace') { return { capability, scope }; }
	const exists = evidence?.verifiedExistence;
	const fileOperation = name === 'delete_file' ? 'delete' : name === 'edit_file' || name === 'NotebookEdit' ? 'edit' :
		exists === 'present' ? 'overwrite' : exists === 'absent' ? 'create' : 'unverified';
	return { capability, scope, fileOperation };
}

export type ToolDecision = 'allow' | 'confirm' | 'deny';

export interface ToolPolicyContext extends ToolEvidence {
	readonly readOnly?: boolean;
	readonly planMode?: boolean;
	/** Minimum restriction from the host's target, version, sandbox and approval checks. */
	readonly required?: ToolDecision;
	/** Optional user policy. Cannot weaken a mandatory check. */
	readonly rule?: ToolDecision;
}

/** Combine restrictions for one dispatch. Re-evaluate with fresh host evidence if the target changes. */
export function resolveToolPolicy(name: string, context: ToolPolicyContext = {}): ToolDecision {
	const { scope, fileOperation } = classifyTool(name, context);
	if (scope === 'unknown' || context.required === 'deny' || context.rule === 'deny'
		|| (context.readOnly && !allowedInReadOnly(name, context)) || (context.planMode && !allowedInPlan(name, context))
		|| (name === 'ExitPlanMode' && !context.planMode) || fileOperation === 'unverified'
		|| ((fileOperation === 'edit' || fileOperation === 'delete') && context.verifiedExistence !== 'present')) {
		return 'deny';
	}
	if (scope === 'external' || name === 'NotebookEdit' || context.required === 'confirm' || context.rule === 'confirm'
		|| ((fileOperation === 'delete' || name === 'run_command') && context.required === undefined)) {
		return 'confirm';
	}
	return 'allow';
}
