/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append } from '../../../../base/browser/dom.js';
import type { DelegationRecord } from '../../../../platform/ai/common/delegation.js';

const delegationStatus: Record<DelegationRecord['status'], string> = {
	pending: '等待中', running: '进行中', completed: '已完成', error: '失败', denied: '已拒绝', aborted: '已取消', blocked: '受阻',
};
export const delegationType: Record<DelegationRecord['type'], string> = {
	Explore: '只读调研', Plan: '方案设计', 'general-purpose': '通用任务', verification: '验证',
};

export function inspectorDisclosure(
	expanded: Set<string>, focusable: Map<string, HTMLElement>,
	parent: HTMLElement, name: string, key: string, title: string | ((summary: HTMLElement) => void),
): HTMLDetailsElement {
	const details = append(parent, $<HTMLDetailsElement>('details.' + name));
	details.open = expanded.has(key);
	details.ontoggle = () => {
		if (!details.isConnected) { return; }
		if (details.open) { expanded.add(key); } else { expanded.delete(key); }
	};
	const summary = append(details, $('summary', { 'data-focus': key }));
	// Native toggle events are queued. Retain the user's click (including
	// keyboard activation) if a workbench update replaces this row first.
	summary.onclick = e => {
		if (e.defaultPrevented || !details.isConnected) { return; }
		e.preventDefault();
		details.open = !details.open;
		if (details.open) { expanded.add(key); } else { expanded.delete(key); }
	};
	if (typeof title === 'string') { summary.textContent = title; } else { title(summary); }
	focusable.set(key, summary);
	return details;
}

function heading(summary: HTMLElement, record: DelegationRecord, paused: boolean): void {
	const { name, status, description } = record;
	append(summary, $('span.codicon.codicon-chevron-right', { 'aria-hidden': 'true' }));
	append(summary, $('bdi.studio-delegation-name', { title: name }, name));
	const notRun = status === 'error' && record.teamCommandNotRun;
	const unconfirmed = status === 'error' && record.teamVerificationUnconfirmed;
	const label = notRun === 'test' ? '测试未运行' : notRun === 'command' ? '命令未运行'
		: unconfirmed ? '验证无结论'
		: paused && status === 'running' ? '已暂停' : delegationStatus[status];
	append(summary, $('span.studio-delegation-status', { 'data-not-run': notRun || undefined, 'data-unconfirmed': unconfirmed || undefined }, label));
	if (description && description !== name) {
		append(summary, $('span.studio-delegation-description', { title: description }, description));
	}
}

function commandReceipts(parent: HTMLElement, record: DelegationRecord): void {
	for (const command of record.commands ?? []) {
		const label = command.kind === 'test' ? '测试命令' : command.kind === 'inspection' ? '查看信息' : '其他命令';
		append(parent, $('.studio-member-command', {}, $('span', {}, '本机 · ' + label), $('span', {}, '退出码 ' + command.exitCode)));
	}
}

function report(parent: HTMLElement, record: DelegationRecord, key: string, focusable: Map<string, HTMLElement>): void {
	if (!record.text) { return; }
	const output = key + ':output';
	focusable.set(output, append(parent, $('pre.studio-delegation-output', {
		tabindex: '0', 'data-focus': output, 'aria-label': record.name + ' 的执行结果',
	}, record.text)));
}

/** Render a single level of private tasks. Only the enclosing member has
 * team actions. Scope focus and expansion to host IDs, never model names. */
export function renderDelegationDetails(
	row: HTMLElement, record: DelegationRecord, key: string, paused: boolean, expanded: Set<string>, focusable: Map<string, HTMLElement>,
): HTMLDetailsElement {
	const member = record.member ?? record.plannedMember;
	const tasks = record.children?.filter(task => task.requestId === record.requestId && task.sessionId === record.sessionId);
	const details = inspectorDisclosure(expanded, focusable, row, 'studio-delegation-details', key, summary => {
		heading(summary, record, paused);
		if (!member) { return; }
		const byline = append(summary, $('span.studio-delegation-member'));
		if (member.role !== record.name) {
			append(byline, $('bdi.studio-delegation-role', { title: member.role }, member.role));
			append(byline, $('span', {}, '·'));
		}
		append(byline, $('bdi.studio-delegation-model', { title: member.model }, member.model));
		if (tasks?.length) {
			const completed = tasks.filter(task => task.status === 'completed').length;
			const label = `子代理已完成 ${completed} 项，共 ${tasks.length} 项`;
			append(byline, $('span.studio-member-task-count', { title: label, 'aria-label': label }, `子代理 ${completed}/${tasks.length}`));
		}
	});
	if (member) {
		const protocol = member.apiType === 'anthropic' ? 'Anthropic 兼容' : 'OpenAI 兼容';
		const info = append(details, $('.studio-delegation-model-info'));
		if (record.memberTask !== undefined) { append(info, $('span', {}, '成员任务 ' + record.memberTask)); }
		append(info, $('span', {}, protocol));
		append(info, $('bdi', {}, member.modelId));
	}
	if (record.member && record.memberTask !== undefined && record.commands?.length) {
		commandReceipts(append(details, $('.studio-delegation-info')), record);
	}
	if (tasks?.length && record.member) {
		const list = append(details, $('.studio-member-tasks', { role: 'list', 'aria-label': record.name + ' 的子代理' }));
		for (const [index, task] of tasks.entries()) {
			const taskKey = key + ':child:' + task.id;
			const item = append(list, $('.studio-member-task', { role: 'listitem', 'data-status': task.status }));
			const nested = inspectorDisclosure(expanded, focusable, item, 'studio-member-task-details', taskKey, summary => heading(summary, task, paused));
			const info = append(nested, $('.studio-delegation-info'));
			const kind = '子代理 ' + (index + 1) + ' · ' + delegationType[task.type];
			append(info, $('span', {}, task.toolCalls === undefined ? kind : `${kind} · 调用工具 ${task.toolCalls} 次`));
			if (task.dependsOn.length) { append(info, $('span', {}, '依赖 · ' + task.dependsOn.join('、'))); }
			commandReceipts(info, task);
			report(nested, task, taskKey, focusable);
		}
	}
	report(details, record, key, focusable);
	return details;
}
