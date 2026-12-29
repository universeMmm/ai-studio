/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../base/common/buffer.js';
import { ExpectedError } from '../../../base/common/errors.js';
import { URI } from '../../../base/common/uri.js';
import type { IFileService } from '../../files/common/files.js';
import type { AIMessage, AITool } from '../common/aiTypes.js';
import { inProject, sameProjectFile } from '../common/projectRules.js';
import { prepareRuleEdit, type RuleEdit } from '../common/ruleDocument.js';
import { agentRuleName } from '../common/ruleFiles.js';
import { ruleLabels, ruleVerbs, type RuleRequest } from '../common/ruleRequest.js';
import type { AgentToolCall } from '../common/toolRuntime.js';
import { type IStudioFileEdits, nativeFileOperation, nativeGlobalRuleOperation, normalizeFileRealpath, StudioFileChanged, StudioFileDenied } from './studioFileEdits.js';

export interface RuleSnapshot {
	readonly value: string;
	readonly location: string;
	readonly legacy?: readonly string[];
	save(value: string, check: () => void): Promise<void>;
}

export interface RuleReview extends Pick<RuleEdit, 'before' | 'after'>, Pick<RuleSnapshot, 'location' | 'legacy'> {
	readonly request: RuleRequest;
}

export interface RuleChange {
	readonly clarifiedDraft?: string;
	readonly request: RuleRequest;
	current(): boolean;
	open(signal: AbortSignal, check: () => void): Promise<RuleSnapshot>;
	confirm(review: RuleReview, signal: AbortSignal): Promise<boolean>;
}

const changed = () => new ExpectedError('规则、会话、模型或权限已变化，请核对后重新发送。');
const unavailable = () => new ExpectedError('无法核对规则文件。请检查本地目录、未保存的编辑和文件权限。');
const maxBytes = 256 * 1024;

function fileFailure(error: unknown, writing: boolean): never {
	if (error instanceof ExpectedError) { throw error; }
	if (error instanceof StudioFileChanged) { throw changed(); }
	if (error instanceof StudioFileDenied) { throw new ExpectedError(error.message); }
	if (writing) { throw new ExpectedError('未能确认规则写入结果，请先检查目标文件，再决定是否重试。'); }
	throw unavailable();
}

/** Preserve both old documents and use the first document's line endings
 * when joining them. Never leave a second BOM in the middle of a rule. */
function legacyDocument(files: readonly { text: string }[]): string {
	const parts = files.map(item => item.text).filter(text => text && text !== '\uFEFF');
	if (parts.length < 2) { return parts[0] ?? ''; }
	const eol = parts.find(text => text.includes('\n'))?.includes('\r\n') ? '\r\n' : '\n';
	return parts.map((text, index) => {
		const body = index ? text.replace(/^\uFEFF/u, '') : text;
		if (/\r(?!\n)/u.test(body) || body.includes('\r\n') && /(^|[^\r])\n/u.test(body)) { throw unavailable(); }
		return body.replace(/\r?\n/gu, eol);
	}).join(eol + eol);
}

export async function runRuleChange(change: RuleChange, signal: AbortSignal, permitted: () => boolean,
	suggest: (messages: AIMessage[], tool: AITool) => Promise<readonly AgentToolCall[]>): Promise<string> {
	const check = () => { if (signal.aborted || !permitted() || !change.current()) { throw changed(); } };
	check();
	const { request } = change;
	const snapshot = await change.open(signal, check);
	check();
	const draft = prepareRuleEdit(request, snapshot.value);
	const calls = await suggest(draft.messages, draft.tool);
	check();
	const { before, after, document } = draft.apply(calls);
	if (VSBuffer.fromString(document).byteLength > (request.scope === 'session' ? 16384 : maxBytes)) {
		throw new ExpectedError('规则内容过长，已停止写入。');
	}
	if (!await change.confirm({ request, before, after, location: snapshot.location, legacy: snapshot.legacy }, signal)) {
		return '已取消，' + ruleLabels[request.scope] + '没有变化。';
	}
	check();
	await snapshot.save(document, check);
	return '已' + ruleVerbs[request.action] + '一条' + ruleLabels[request.scope] + '。从下一轮起生效。';
}

/** Snapshot the exact file revisions the user reviews. The native helper
 * rejects links and stale targets at commit, even after the last UI check. */
export async function openRuleFile(files: Pick<IFileService, 'realpath'>, edits: Pick<IStudioFileEdits, 'useNative' | 'isDirty'>,
	target: { home: URI; project?: undefined } | { home?: URI; project: URI }, signal: AbortSignal, check: () => void): Promise<RuleSnapshot> {
	const root = target.project ?? target.home;
	const global = !target.project;
	check();
	if (!edits.useNative || !inProject(root, root, [])) { throw unavailable(); }
	const canonical = async (uri: URI) => normalizeFileRealpath(await files.realpath(uri).catch(() => undefined));
	const physical = await canonical(root);
	if (!physical || !inProject(physical, physical, [])) { throw unavailable(); }
	if (target.project && target.home) {
		const home = await canonical(target.home);
		if (!home) { throw unavailable(); }
		if (sameProjectFile(physical, URI.joinPath(home, '.ai-studio')) || sameProjectFile(root, URI.joinPath(target.home, '.ai-studio'))) {
			throw new ExpectedError('此目录用于全局规则。请明确更改全局规则，或选择其他项目。');
		}
	}
	const directory = global ? URI.joinPath(physical, '.ai-studio') : physical;
	const location = URI.joinPath(directory, agentRuleName);
	const guard = (uri: URI) => {
		check();
		const logical = URI.joinPath(global ? URI.joinPath(root, '.ai-studio') : root, uri.path.slice(uri.path.lastIndexOf('/') + 1));
		if (edits.isDirty(uri, [logical])) { throw unavailable(); }
	};
	const probe = () => global ? nativeGlobalRuleOperation(physical, location, signal, 'probeParent')
		: nativeFileOperation([physical], location, signal, 'probeParent');
	const read = async (name: string) => {
		const uri = URI.joinPath(directory, name);
		guard(uri);
		const data = global ? await nativeGlobalRuleOperation(physical, uri, signal) : await nativeFileOperation([physical], uri, signal);
		if (data && (!data.native || data.value.byteLength > maxBytes)) { throw unavailable(); }
		const text = data ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data.value.buffer) : '';
		return { name, text, revision: data?.native };
	};
	const inspect = async () => {
		check();
		if (!sameProjectFile(await canonical(root), physical)) { throw changed(); }
		const main = await read(agentRuleName);
		const parent = main.revision ? undefined : await probe();
		const legacy = main.revision ? [] : [await read('CLAUDE.md'), ...(!global ? [await read('AGENTS.md')] : [])].filter(item => item.revision);
		return { parent, main, legacy };
	};
	const snapshot = await inspect().catch(error => fileFailure(error, false));
	const legacy = snapshot.legacy;
	const value = snapshot.main.revision ? snapshot.main.text : legacyDocument(legacy);
	if (VSBuffer.fromString(value).byteLength > maxBytes) { throw unavailable(); }
	return {
		value, location: location.fsPath, legacy: legacy.map(item => item.name),
		async save(text, check) {
			const bytes = VSBuffer.fromString(text).buffer;
			if (bytes.byteLength > maxBytes || JSON.stringify(await inspect().catch(error => fileFailure(error, false))) !== JSON.stringify(snapshot)) { throw changed(); }
			guard(location);
			for (const item of legacy) { guard(URI.joinPath(directory, item.name)); }
			const expected = snapshot.main.revision ?? { create: true as const, parentIdentity: snapshot.parent };
			check();
			const write = global ? nativeGlobalRuleOperation(physical, location, signal, { bytes, expected })
				: nativeFileOperation([physical], location, signal, { bytes, expected });
			await write.catch(error => fileFailure(error, true));
		},
	};
}
