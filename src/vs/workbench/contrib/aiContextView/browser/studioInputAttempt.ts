/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append } from '../../../../base/browser/dom.js';
import type { InputAttempt } from '../../../../platform/ai/common/inputRecord.js';
import { includesGlobalRules, includesProjectRules, includesSessionRules } from '../../../../platform/ai/common/ruleFiles.js';
import { confirmedMemberTools } from '../../../../platform/ai/common/teamModelInput.js';

function updateLabel({ first, last }: NonNullable<InputAttempt['pauseUpdate']>): string {
	return '补充 ' + (first === last ? first : first + '–' + last);
}

function ruleChecks(attempt: InputAttempt) {
	const rows: { label: string; included: boolean }[] = [];
	const system = attempt.memberRules;
	if (system) {
		const included = system.state === 'included';
		if (includesGlobalRules(system.scope)) { rows.push({ label: '全局规则', included }); }
		if (includesProjectRules(system.scope)) { rows.push({ label: '项目规则', included }); }
		if (includesSessionRules(system.scope)) { rows.push({ label: '会话规则', included }); }
	}
	if (attempt.sharedRules) { rows.push({ label: '共同规则', included: attempt.sharedRules === 'included' }); }
	return rows;
}

/** Request order differs from task launch order during parallel work. */
export function renderInputAttemptHeading(header: HTMLElement, attempt: InputAttempt): void {
	const state = attempt.cancelled ? (attempt.stage === 'beforeSendFailed' ? '发送前取消' : '提交后取消，未确认响应') : attempt.stage === 'response' ? attempt.extensionKey ? '扩展已响应' : '收到响应 · HTTP ' + attempt.status
		: attempt.stage === 'submitted' ? '已提交，未确认响应' : attempt.stage === 'transportFailed' ? '传输失败' : '发送前失败';
	append(header, $('span.codicon.codicon-chevron-right', { 'aria-hidden': 'true' }));
	const purpose = attempt.sessionReading ? '阅读会话资料' : attempt.purpose === 'summary' ? '压缩历史' : '对话';
	const title = append(header, $('strong'));
	if (attempt.memberTask !== undefined) {
		title.classList.add('studio-team-request');
		append(title, $('span', {}, '#' + attempt.sequence + ' · 成员任务 ' + attempt.memberTask));
		if (attempt.memberChild !== undefined) { append(title, $('span', {}, ' 子代理 ' + attempt.memberChild)); }
	} else {
		const owner = attempt.delegate === undefined ? '' : '子助手 ' + attempt.delegate + ' · ';
		title.textContent = '#' + attempt.sequence + ' · ' + owner + purpose;
	}
	append(header, $('span', {}, state));
	if (attempt.delegate !== undefined) { header.classList.add('studio-delegated-request'); }
	const parts = [attempt.messages + ' 条消息'];
	if (attempt.memberTask !== undefined) { parts.unshift(purpose); }
	if (attempt.extensionKey) { parts.push(attempt.extensionKey); }
	if (attempt.images) { parts.push(attempt.images + ' 张图片'); }
	if (attempt.toolResults) { parts.push(attempt.toolResults + ' 项工具结果'); }
	if (attempt.compaction) { parts.push('已压缩历史'); }
	const rules = ruleChecks(attempt);
	if (rules.length) {
		const label = rules.length === 1 ? rules[0].label : rules.length + ' 类规则';
		parts.push(rules.every(rule => rule.included) ? label + '已提交' : rules.length === 1 ? label + '未核验' : '部分规则未核验');
	}
	if (attempt.pauseUpdate) {
		parts.push(updateLabel(attempt.pauseUpdate) + (attempt.pauseUpdate.state === 'included' ? ' 已提交' : ' 未核验'));
	}
	const counts = append(header, $('small'));
	if (attempt.memberTask === undefined) { counts.textContent = parts.join(' · '); }
	else {
		counts.classList.add('studio-team-request');
		for (const part of parts) { append(counts, $('span', {}, part)); }
	}
}

export function renderTaskInputChecks(body: HTMLElement, attempt: InputAttempt): void {
	const tools = confirmedMemberTools(attempt);
	if (tools) {
		const text = tools.commands
			? '已提交命令工具。是否获准运行，请查看执行记录。'
			: '本次请求的工具清单不含命令工具。';
		append(body, $('small.studio-request-tools', {}, text));
	}
	const rules = ruleChecks(attempt);
	if (rules.length) {
		const list = append(body, $('dl.studio-request-sources.studio-request-rules', {
			'aria-label': '本次请求的规则', title: '仅核对请求中是否包含规则。模型是否遵守，请查看执行结果。',
		}));
		for (const { label, included } of rules) {
			append(list, $('dt', {}, label), $('dd', {}, included ? '已提交' : '未核验'));
		}
	}
	const update = attempt.pauseUpdate;
	if (update) {
		const text = update.state === 'included'
			? '本次请求已带上暂停后的' + updateLabel(update) + '。'
			: '无法确认本次请求是否完整带上暂停后的' + updateLabel(update) + '。';
		append(body, $('small.studio-request-update', {}, text));
	}
}
