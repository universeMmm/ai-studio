/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import { type TeamChoice, type TeamMember, validateTeam } from './modelTeam.js';

// Keep short labels such as “后端开发”, “测试工程师” and “API 设计”.
// A verb followed by a concrete object belongs in a separate message.
const instruction = /(?:请|这次|本轮|接着|然后|同时|之后|最后|并且|负责(?!人$)|需要|帮我|实现|完成|执行|修改|修复|补充|更新|添加|新增|生成|整理|运行|排查|解决|创建|删除|写(?!$)|做|干|跑)|^(?:write|fix|create|implement|run|add|update|build|review|test)\s+(?!(?:engineer|lead|manager)$)/iu;
const work = /(?:开发|测试|验证|审查|检查|评审|设计|构建|部署|重构|分析|优化|维护|处理)(?!\s*(?:工程师|设计师|专家|负责人|经理|主管|专员|人员|员|师|组|组长|助手|文档|自动化)?\s*\d*$)/u;

/** Only explicit session-planning commands may change responsibilities.
 * Return local deployment references, never instructions for a provider. */
export function planTeamRoles(text: string, models: readonly TeamChoice[], currentName?: string): readonly TeamMember[] | undefined {
	const draft = text.trim();
	if (draft === '清空分工') { return []; }
	const header = /^(?:分工|职责)[ \t]*[:：]/u.exec(draft);
	if (!header) { return; }
	const roles = draft.slice(header[0].length).trim().replace(/。$/u, '');
	const members: TeamMember[] = [];
	const selected = new Set<string>();
	for (const entry of roles.split(/[,，、;；]\s*|\r\n?|[\n\u2028\u2029]/u)) {
		const match = /^(.+?)(?:负责|[=＝])(.+)$/u.exec(entry);
		const name = match?.[1].trim();
		const role = match?.[2].trim();
		if (!name || !role || role.length > 24 || instruction.test(role) || work.test(role)) {
			throw new ExpectedError('请只填写模型和职责，例如“分工：Claude 负责后端，GPT 负责测试”。具体任务请另发一条消息。');
		}
		const matches = models.filter(model => name === '你'
			? !!currentName && model.name === currentName
			: model.name === name || model.modelId === name);
		if (!matches.length) { throw new ExpectedError('找不到对应的工作区模型，请使用已配置的完整模型名称。'); }
		if (matches.length !== 1) { throw new ExpectedError('有多个模型匹配，请为每个连接使用唯一的配置名。'); }
		const model = matches[0].id;
		if (selected.has(model)) { throw new ExpectedError('同一个模型连接只能指定一次职责。'); }
		selected.add(model);
		members.push({ model, role });
	}
	return validateTeam(members, models, true);
}
