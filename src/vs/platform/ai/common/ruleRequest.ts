/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hasKey } from '../../../base/common/types.js';

/** Bound to the user's current foreground draft. Neither the model nor a
 * workspace can choose the destination, operation, or a path. */
export type RuleTarget = 'global' | 'project' | 'session';
export type RuleAction = 'add' | 'edit' | 'remove';
export interface RuleRequest {
	readonly action: RuleAction;
	readonly scope: RuleTarget;
	readonly body: string;
}
type RuleQuestion = Pick<RuleRequest, 'action'> & Partial<Pick<RuleRequest, 'scope' | 'body'>>;
export type RuleIntent = RuleRequest | { readonly clarification: string; readonly pendingRule?: RuleQuestion };

export const ruleLabels = { global: '全局规则', project: '项目规则', session: '会话规则' } as const;
export const ruleVerbs = { add: '增加', edit: '修改', remove: '删除' } as const;

const scopes = /(?:全局|全软件|所有项目|(?:当前|这个|本|该|本次|这次)?(?:项目|仓库|会话|对话|聊天))/u;
const actions = /(?:新增|添加|增加|加上|加|写入|修改|调整|更改|更新|替换|删除|移除|删掉|去掉|删)/u;
const otherOperation = new RegExp('(?:[，,。；;]|然后|同时|并且|顺便|以及)\\s*(?:再|请|也|并)?\\s*' + actions.source + '\\s*(?:一条)?' + scopes.source + '?的?规则', 'u');
const zh = new RegExp('^(?:我想(?:要)?|我要|请(?:你)?|麻烦(?:你)?)?\\s*(?:帮我|给我)?\\s*(?:(?:给|为|在|向)?\\s*(' + scopes.source + ')(?:的?规则(?:里|中|内|下)|里|中|内|下|的)?\\s*[,，]?\\s*)?'
	+ '(' + actions.source + ')\\s*(?:(?:一|1)?(?:个|条)\\s*)?(?:新的?\\s*)?(' + scopes.source + ')?(?:的)?\\s*规则(.*)$', 'su');
const replace = new RegExp('^(?:请(?:你)?)?\\s*(?:帮我)?\\s*(?:将|把)\\s*(' + scopes.source + ')?的?规则(?:里|中)?的?\\s*(.+?(?:替换成|改为|改成|修改为|更新为).+)$', 'su');
const en = /^(?:please\s+)?(add|create|edit|update|change|replace|remove|delete)\s+(?:(?:a|the|one)\s+)?(?:(global|project|session|chat)\s+)?rule\b(.*)$/isu;

function target(value?: string): RuleTarget | undefined {
	if (!value) { return undefined; }
	if (/^(?:全局|所有项目|全软件|global)$/iu.test(value)) { return 'global'; }
	return /会话|对话|聊天|^chat$|^session$/iu.test(value) ? 'session' : 'project';
}

function action(verb: string): RuleAction {
	if (/^(?:删|移除|去掉|remove|delete)/iu.test(verb)) { return 'remove'; }
	return /^(?:加|增加|新增|添加|写入|add|create)/iu.test(verb) ? 'add' : 'edit';
}

/** Parse the whole draft, never search quoted examples, slash expansions,
 * attached files, team assignments, model text or older messages. */
export function ruleIntent(message: string): RuleIntent | undefined {
	if (typeof message !== 'string') { return undefined; }
	const draft = message.trim();
	if (!draft || draft.length > 4096 || /[?？]|(?:吗|呢|么|如何|怎么|示例|例子|请勿执行|不要执行|不用执行|先别执行|仅讨论)[。！! ]*$|\x60{3}|~~~/iu.test(draft)) { return undefined; }
	const chinese = zh.exec(draft);
	const change = !chinese && replace.exec(draft);
	const english = chinese || change ? null : en.exec(draft);
	if (!chinese && !change && !english) { return undefined; }
	const [verb, before, after, rest] = chinese ? [chinese[2], chinese[1], chinese[3], chinese[4]]
		: change ? ['修改', change[1], undefined, change[2]] : [english![1], english![2], undefined, english![3]];
	if (/^\s*(?:时|后(?:怎么|如何|应该|再|能|就|会)|前(?:需要|先|怎么)|的(?:逻辑|时机|场景|方式|功能|问题|流程)|是|会|应该|需要|功能|逻辑|按钮|入口|界面|页面|模块|系统|流程|场景|设置|机制|优先级|这(?:个|件|几)|示例|示范|文件|引擎|解析|相关|配置|支持|有什么|怎么|如何|能否|是否)/u.test(rest)
		|| /^\s+(?:is|was|would|should|when|example|button|dialog|feature|file|parser|support)\b/iu.test(rest)) { return undefined; }
	const scope = target(before ?? after);
	const operation = action(verb);
	const body = rest.replace(/^[\s:：，,。]+/u, '').trim();
	const one = !!body && !/[\r\n\u2028\u2029]/u.test(body) && body.length <= 1024 && !otherOperation.test(body)
		&& !/^(?:全部|所有|所有的|全部的|all)[。.!！]?$/iu.test(body);
	if (!scope && !body) {
		const example = operation === 'edit' ? '把用 npm 改为用 pnpm' : '用 pnpm 运行测试';
		return { clarification: '要' + ruleVerbs[operation] + '全局、项目还是当前会话的规则？请回复范围和内容，例如“项目：' + example + '”。', pendingRule: { action: operation } };
	}
	if (!scope && one) {
		return { clarification: '这条规则要用在哪里？请直接回复“全局”“项目”或“当前会话”。', pendingRule: { action: operation, body } };
	}
	if (!scope || before && after && target(after) !== scope) {
		return { clarification: '要更改全局、项目还是当前会话的规则？请写明范围和内容，例如“增加项目规则：用 pnpm 运行测试”。' };
	}
	if (!one) {
		if (!body) {
			const example = operation === 'edit' ? '把用 npm 改为用 pnpm' : '用 pnpm 运行测试';
			return { clarification: '请回复要' + ruleVerbs[operation] + '的' + ruleLabels[scope] + '，例如“内容：' + example + '”。', pendingRule: { action: operation, scope } };
		}
		return { clarification: '请一次写明一条' + ruleLabels[scope] + (operation === 'add' ? '的内容。' : operation === 'edit' ? '的原文和新内容。' : '的原文。') };
	}
	return { scope, action: operation, body };
}

/** A single explicit answer can only complete the immediately preceding
 * authorized draft. In particular "项目" is never a standalone command. */
export function completeRuleScope(previous: string, reply: string): RuleRequest | undefined {
	const intent = ruleIntent(previous);
	if (!intent || !hasKey(intent, { clarification: true }) || !intent.pendingRule || reply.length > 4096) { return; }
	const { action, scope: fixed, body } = intent.pendingRule;
	if (!body) {
		const match = /^(全局|项目|本项目|当前项目|会话|本次会话|本会话|当前会话|对话|global|project|session|chat|内容|content)(?:规则)?[ \t]*[:：][ \t]*(.+)$/iu.exec(reply.trim());
		if (!match) { return; }
		const scope = /^(?:内容|content)$/iu.test(match[1]) ? fixed : target(match[1]);
		if (!scope || fixed && fixed !== scope) { return; }
		const filled = ruleIntent(ruleVerbs[action] + ruleLabels[scope] + '：' + match[2]);
		return filled && !hasKey(filled, { clarification: true }) ? filled : undefined;
	}
	const choice = /^(?:就用|设为|选|用)?\s*(全局|项目|本项目|当前项目|当前会话|本次会话|会话|本会话|当前对话|对话|global|project|session|chat)(?:规则)?[。.!！]?$/iu.exec(reply.trim());
	const scope = target(choice?.[1]);
	return scope && { action, body, scope };
}
