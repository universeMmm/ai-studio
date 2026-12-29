/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*---------------------------------------------------------------------------------------------
 *  AI Studio — Tool names shared by chat messages and the task inspector.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../nls.js';

import type { AgentToolProgress } from '../../../../platform/ai/common/agentRunResult.js';

export function progressLabel(event: AgentToolProgress): string {
	switch (event.phase) {
		case 'reading': return localize('studio.tool.reading', '读取中');
		case 'lines': return localize('studio.tool.lines', '已读取 {0} 行', event.count);
		case 'committed': return localize('studio.tool.committed', '已写入变更');
		case 'running': return localize('studio.tool.running', '进行中');
	}
}

const names: Record<string, string> = {
	delete_file: localize('studio.tool.delete', "删除文件"),
	NotebookRead: localize('studio.tool.notebookRead', "读取笔记本"),
	NotebookEdit: localize('studio.tool.notebookEdit', "编辑单元格"),
	read_file: localize('studio.tool.read', "读取文件"), write_file: localize('studio.tool.write', "写入文件"),
	edit_file: localize('studio.tool.edit', "编辑文件"), list_directory: localize('studio.tool.list', "查看目录"),
	search_files: localize('studio.tool.files', "查找文件"), search_pattern: localize('studio.tool.pattern', "搜索文本"),
	search_content: localize('studio.tool.index', "检索代码"), read_lints: localize('studio.tool.lints', "查看诊断"),
	web_fetch: localize('studio.tool.fetch', "读取网页"), web_search: localize('studio.tool.search', "搜索网页"),
	run_command: localize('studio.tool.shell', "运行命令"), Agent: localize('studio.tool.agent', "调用子智能体"),
	BackgroundTask: localize('studio.tool.background', "查看后台任务"),
	TaskCreate: localize('studio.tool.taskAdd', "创建任务"), TaskUpdate: localize('studio.tool.taskUpdate', "更新任务"),
	TaskList: localize('studio.tool.taskList', "查看任务"), TaskGet: localize('studio.tool.taskGet', "获取任务"),
	EnterPlanMode: localize('studio.tool.plan', "开始规划"), ExitPlanMode: localize('studio.tool.planReview', "提交计划"),
	SendMessage: localize('studio.tool.message', "发送消息"), LocalMemoryRecall: localize('studio.tool.memory', "查找记忆"),
	AskUserQuestion: localize('studio.tool.question', "确认需求"),
	ProposeProjectMemory: localize('studio.tool.projectMemory', "建议保存项目记忆"),
	Skill: localize('studio.tool.skill', "加载技能"),
};

/** Unknown extension identifiers can include project- or provider-specific text. */
export function shareToolId(name: string | undefined): string {
	return name && Object.hasOwn(names, name) ? name : 'external';
}

export function studioToolLabel(tool: string, parameters?: Record<string, unknown>): string {
	const label = names[tool] ?? tool;
	if (!parameters) { return label; }
	if (tool === 'Skill' && typeof parameters.name === 'string') {
		return label + ' · ' + parameters.name + (typeof parameters.source === 'string' ? ' · ' + parameters.source : '');
	}
	if (tool === 'BackgroundTask') {
		return parameters.action === 'stop' ? localize('studio.tool.backgroundStop', "停止后台任务")
			: parameters.action === 'wait' ? localize('studio.tool.backgroundWait', "等待后台任务") : label;
	}
	if (tool === 'Agent' || tool === 'SendMessage') {
		const detail = tool === 'Agent' ? parameters.description || parameters.name : parameters.to;
		const target = typeof detail === 'string' ? detail.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
		if (tool === 'Agent' && parameters.run_in_background === true) {
			const start = localize('studio.tool.backgroundStart', "启动后台任务");
			return target ? start + ' · ' + target : start;
		}
		if (target) { return (tool === 'Agent' ? '子任务' : '发送消息') + ' · ' + target; }
	}
	// A proposed absolute path may point to a sibling of the project that
	// the user ultimately picks. Only the settled change list names the root.
	if (typeof parameters.path === 'string' && /^(?:[a-z]:[\\/]|[\\/])/i.test(parameters.path) && ['read_file', 'write_file', 'edit_file', 'NotebookRead', 'NotebookEdit'].includes(tool)) {
		const name = parameters.path.split(/[\\/]/).pop();
		return name ? label + ' · ' + name.replace(/\s+/g, ' ').slice(0, 100) : label;
	}
	const target = parameters.path ?? parameters.query ?? parameters.pattern ?? parameters.command ?? parameters.url;
	return typeof target === 'string' && target ? label + ' · ' + target.replace(/\s+/g, ' ').slice(0, 100) : label;
}
