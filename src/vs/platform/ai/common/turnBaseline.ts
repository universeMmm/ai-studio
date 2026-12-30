/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { maxBaselineEntries, type GitBaseline } from './gitBaseline.js';

export type TurnBaseline = GitBaseline | { readonly ok: false; readonly reason: 'dirty' | 'untrusted' | 'multiRoot' };

const explanations: Record<Extract<TurnBaseline, { ok: false }>['reason'], string> = {
	dirty: '项目有未保存的编辑',
	untrusted: '工作区尚未受信任',
	multiRoot: '当前工作区包含多个项目',
	unsupported: '当前环境暂不支持本地基线',
	scope: '本地项目范围无法核实',
	repositoryMismatch: '当前仓库与原轮次的仓库不同',
	permission: '没有权限读取项目文件或仓库',
	notRepository: '项目根目录没有 Git 仓库',
	noCommit: '仓库还没有提交',
	unsafe: '无法核实仓库或文件身份',
	sensitive: '项目含受保护的路径',
	untracked: '有未跟踪的文件未纳入基线',
	intentToAdd: '有文件仅用 git add -N 标记，尚未暂存内容',
	conflict: '暂存区有未解决的冲突',
	tooLarge: '核对超出时间或大小上限',
	changed: '核对期间项目已变化',
	cancelled: '已停止核对',
	git: '无法读取 Git 信息',
};

const digest = (value: unknown): boolean => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export function isTurnBaseline(value: unknown): value is TurnBaseline {
	const item = value as TurnBaseline;
	if (!item || typeof item.ok !== 'boolean') { return false; }
	if (!item.ok) { return Object.keys(item).length === 2 && typeof item.reason === 'string' && Object.hasOwn(explanations, item.reason); }
	const hasIdentity = Object.hasOwn(item, 'sourceIdentity');
	const hasExcluded = Object.hasOwn(item, 'untracked');
	return item.kind === 'fingerprint' && Object.keys(item).length === 10 + Number(hasIdentity) + Number(hasExcluded)
		&& (hasIdentity ? digest(item.sourceIdentity) : item.sourceIdentity === undefined)
		&& (hasExcluded ? hasIdentity && item.untracked !== undefined && Number.isSafeInteger(item.untracked)
			&& item.untracked > 0 && item.untracked <= maxBaselineEntries : item.untracked === undefined)
		&& typeof item.commit === 'string' && (/^[a-f0-9]{40}$/.test(item.commit) || digest(item.commit))
		&& [item.index, item.repository, item.fingerprint].every(digest)
		&& [item.tracked, item.staged, item.changed, item.ignored].every(n => Number.isSafeInteger(n) && n >= 0);
}

export function baselineFailureMessage(reason: Extract<TurnBaseline, { ok: false }>['reason']): string {
	return explanations[reason];
}

export function baselineDescription(value: TurnBaseline): string {
	if (!value.ok) { return baselineFailureMessage(value.reason) + '，仅可分出对话。'; }
	const ignored = value.ignored ? ' · 已忽略 ' + value.ignored + ' 项' : '';
	const untracked = value.untracked ? ' · 未跟踪 ' + value.untracked + ' 项未纳入' : '';
	return '提交 ' + value.commit.slice(0, 8) + ' · 已暂存 ' + value.staged + ' 项 · 相对提交改动 ' + value.changed
		+ ' 项' + ignored + untracked + '。仅记录指纹，暂不支持还原。';
}
