/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { equals } from '../../../../base/common/objects.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import type { TemplateState } from '../../../../platform/ai/browser/projectTemplateReview.js';
import type { InputRecord } from '../../../../platform/ai/common/inputRecord.js';
import type { ModelInputState } from '../../../../platform/ai/common/modelInput.js';
import type { ToolPolicyState } from '../../../../platform/ai/common/toolPolicyInput.js';
import type { BuiltInInputState } from '../../../../platform/ai/common/builtInInput.js';
import type { SlashInputState } from '../../../../platform/ai/common/slashInput.js';
import type { RootRuleReview } from '../../../../platform/ai/common/rootRuleInput.js';
import { historyInputBinding, localRuleBinding, modelInputBinding, personalRuleBinding, projectMemoryBinding, projectSettingsBinding, projectSkillsBinding, projectTemplateBinding, reviewGitContext, reviewGitInputs, reviewInputCoverage, reviewStart, rootRuleBinding, sessionRuleBinding, slashInputBinding, submittedInlineInputs, toolPolicyBinding, userMemoryBinding, type MemoryState, type StartReviewIssue } from '../../../../platform/ai/common/startReview.js';
import { formatStudioPdfRange } from '../../../../platform/ai/common/studioPdf.js';
import { teamInputOverview, type TeamConnectionState } from '../../../../platform/ai/common/teamModelInput.js';
import { baselineDescription } from '../../../../platform/ai/common/turnBaseline.js';
import { isVerifiableStart, type TurnContents } from '../../../../platform/ai/common/turnContents.js';
import { ByteSize } from '../../../../platform/files/common/files.js';
import type { HistoryCheck } from './studioHistoryInput.js';
import type { QuestionCheck } from './studioQuestion.js';
import type { InlineInputCheck } from './studioInlineInputs.js';
import type { TurnObservation } from './studioTurnBaseline.js';
import type { SelectionDifference } from './studioTurnSelection.js';
import './media/studioStartReview.css';

const $ = dom.$;

// Rounding a partial UTF-8 character up would overstate what was sent.
export function exactInputSize(bytes: number): string {
	return bytes % ByteSize.KB ? localize('studio.start.bytes', '{0} 字节', bytes)
		: localize('studio.start.kb', '{0} KB', bytes / ByteSize.KB);
}

export function reason(issue: StartReviewIssue): string {
	if (issue === 'missing') { return localize('studio.start.missing', '没有可用的起始代码记录。'); }
	if (issue === 'invalid') { return localize('studio.start.invalid', '起始代码记录不完整。'); }
	return baselineDescription({ ok: false, reason: issue });
}

export function showSelectionDifference(panel: HTMLElement, difference: SelectionDifference): void {
	const labels: Record<SelectionDifference['relation'], string> = {
		same: localize('studio.selection.same', '选区相同'),
		moved: localize('studio.selection.moved', '位置变了，内容相同'),
		expanded: localize('studio.selection.expanded', '当前选区包含原选区'),
		reduced: localize('studio.selection.reduced', '当前选区是原选区的一部分'),
		overlap: localize('studio.selection.overlap', '两段选区部分重叠'),
		separate: localize('studio.selection.separate', '两段选区没有重叠'),
	};
	const list = $('dl');
	const row = (name: string, { range: [line, column, endLine, endColumn], bytes }: SelectionDifference['original']) => {
		const range = localize('studio.selection.range', '{0} 行 {1} 列至 {2} 行 {3} 列', line, column, endLine, endColumn);
		dom.append(list, $('dt', undefined, name), $('dd', undefined, $('span', undefined, range), $('small', undefined, exactInputSize(bytes))));
	};
	row(localize('studio.selection.original', '原请求'), difference.original);
	row(localize('studio.selection.current', '当前选区'), difference.current);
	dom.reset(panel, $('strong', undefined, labels[difference.relation]), list,
		$('small', undefined, localize('studio.selection.exclusive', '范围不含结束位置。仅在本机对比，未发送当前选区。')));
}

export function showContents(panel: HTMLElement, contents: TurnContents): void {
	const { staged, files, bytes, both, reverted } = contents;
	const list = $('dl');
	const layer = (key: 'index' | 'disk', label: string, title: string) => {
		const changes = key === 'index' ? staged : contents;
		const value = $('dd');
		const count = (name: string, n: number) => {
			if (n) { dom.append(value, $('span', undefined, name, $('b', undefined, String(n)))); }
		};
		if (key === 'index') { count(localize('studio.start.added', '新增'), staged.added); }
		count(localize('studio.start.modified', '修改'), changes.modified);
		count(localize('studio.start.modeOnly', '仅执行权限'), changes.modeOnly);
		count(localize('studio.start.deleted', '删除'), changes.deleted);
		if (!value.childElementCount) { dom.append(value, $('small', undefined, localize('studio.start.clean', '无变化'))); }
		dom.append(list, $('div', { 'data-layer': key }, $('dt', { title, 'aria-label': label + ' · ' + title }, label), value));
	};
	layer('index', localize('studio.start.indexLabel', '已暂存'), localize('studio.start.indexFrom', '基准提交与暂存区对比'));
	layer('disk', localize('studio.start.diskLabel', '未暂存'), localize('studio.start.diskFrom', '暂存区与磁盘对比'));

	const summary = localize('studio.start.diskTotal', '磁盘上有 {0} 个文件，共 {1}', files, ByteSize.formatSize(bytes));
	const unchanged = files - contents.modified - contents.modeOnly;
	const same = unchanged > 0 && (unchanged !== files || contents.deleted > 0) ? localize('studio.start.sameBytes', '，其中 {0} 个与暂存区一致', unchanged) : '';
	dom.reset(panel, list, $('small', undefined, summary + same));
	if (both) {
		const overlap = dom.append(panel, $('small', { 'data-overlap': '' }, localize('studio.start.both', '{0} 个文件暂存后又有改动', both)));
		if (reverted) {
			const explanation = both === reverted
				? localize('studio.start.restored', '，已与基准提交一致')
				: localize('studio.start.reverted', '，其中 {0} 个已与基准提交一致', reverted);
			dom.append(overlap, $('span', { 'data-reverted': '' }, explanation));
		}
	}
}

function showUnverifiedContext(parent: HTMLElement, groups: ReturnType<typeof reviewInputCoverage>['unverified'], panel?: HTMLDetailsElement): void {
	const names = {
		rules: localize('studio.start.pendingRules', '规则或模板'),
		editor: localize('studio.start.pendingEditor', '编辑器上下文'),
		retrieval: localize('studio.start.pendingRetrieval', '检索片段'),
		history: localize('studio.start.pendingHistory', '历史问答'),
		memory: localize('studio.start.pendingMemory', '用户记忆'),
		projectMemory: localize('studio.start.pendingProjectMemory', '项目记忆'),
		commands: localize('studio.start.pendingCommand', '斜杠命令'),
		supplement: localize('studio.start.pendingSupplement', '补充消息'),
		skill: localize('studio.start.pendingSkill', '技能'),
		extensionTool: localize('studio.start.pendingTool', '扩展工具'),
	};
	const coverage = (group: typeof groups[number]) => {
		switch (group.state) {
			case 'unverified': return localize('studio.start.includedCount', '已加入 {0} 项', group.count);
			case 'partial': return localize('studio.start.partialCount', '仅部分内容 {0} 项', group.count);
			case 'summary': return localize('studio.start.summaryOnlyCount', '仅摘要 {0} 项', group.count);
			case 'path': return group.kind === 'editor'
				? localize('studio.start.editorPathCount', '仅路径和光标 {0} 项', group.count)
				: localize('studio.start.pathOnlyCount', '仅路径 {0} 项', group.count);
			case 'omitted': return localize('studio.start.omittedCount', '成功请求未含 {0} 项', group.count);
			case 'missing': return localize('studio.start.unknownCount', '记录不足 {0} 项', group.count);
		}
	};
	if (groups.length === 1) {
		const [item] = groups;
		dom.append(parent, $('small.studio-start-context', undefined,
			localize('studio.start.singleSource', '{0}未核验 · {1}', names[item.kind], coverage(item))));
		return;
	}
	const details = dom.append(parent, panel ?? $<HTMLDetailsElement>('details'));
	details.className = 'studio-start-unverified';
	dom.reset(details);
	const total = groups.reduce((sum, group) => sum + group.count, 0);
	dom.append(details, $('summary', undefined, renderIcon(Codicon.chevronRight),
		localize('studio.start.pendingSources', '有 {0} 项上下文未核验', total),
		$('small', undefined, groups.every(group => group.state === 'missing')
			? localize('studio.start.pendingIncomplete', '输入记录不足')
			: localize('studio.start.pendingHint', '以成功请求为准'))));
	const list = dom.append(details, $('dl'));
	for (const group of groups) {
		dom.append(list, $('dt', undefined, names[group.kind]), $('dd', undefined, coverage(group)));
	}
}

const unverifiedRemainder = localize('studio.start.other', '其余上下文未核验。');

export interface SourceReview {
	readonly state: 'ready' | 'same' | 'different' | 'unavailable';
	readonly button: HTMLButtonElement;
}

interface InputChecks {
	readonly contextDetails?: HTMLDetailsElement;
	readonly sessions?: SourceReview;
	readonly personal?: SourceReview;
	readonly personalRule?: SourceReview;
	readonly sessionRule?: 'same' | 'different' | 'unavailable';
	readonly rootRule?: RootRuleReview;
	readonly projectSkills?: SourceReview;
	readonly inline?: InlineInputCheck;
	readonly memory?: MemoryState;
	readonly template?: TemplateState;
	readonly projectSettings?: 'same' | 'different' | 'unavailable';
	readonly modelInput?: ModelInputState;
	readonly teamConnections?: TeamConnectionState;
	readonly memberPolicy?: ToolPolicyState;
	readonly toolPolicy?: ToolPolicyState;
	readonly builtIns?: BuiltInInputState;
	readonly localRules?: 'same' | 'different' | 'unavailable';
	readonly commandState?: SlashInputState;
	readonly history?: HistoryCheck['state'];
}

export function showResult(parent: HTMLElement, record: InputRecord | undefined, observation: TurnObservation, verifiedQuestion: boolean,
	{ sessions, contextDetails, personal, personalRule: checkedPersonalRule, rootRule: checkedRoot, sessionRule, projectSkills, inline, memory, template, projectSettings: checkedSettings,
		modelInput, teamConnections, memberPolicy, toolPolicy, builtIns, localRules: checkedRules, commandState, history }: InputChecks) {
	let summaryRow: HTMLElement | undefined;
	let personalRuleRow: HTMLElement | undefined;
	let skillRow: HTMLElement | undefined;
	let selectionRow: HTMLElement | undefined;
	const current = observation.baseline;
	const review = reviewStart(record, current);
	const original = record?.baseline;
	const labels = {
		same: [Codicon.check, localize('studio.start.same', '一致')],
		different: [Codicon.diffModified, localize('studio.start.different', '已变化')],
		unknown: [Codicon.question, localize('studio.start.unknown', '无法核对')],
		unavailable: [Codicon.question, localize('studio.start.unavailable', '无法读取原文件或选区')],
		unverified: [Codicon.info, localize('studio.start.noVersion', '无版本记录')],
		partial: [Codicon.info, localize('studio.start.partial', '仅部分内容')],
		summary: [Codicon.info, localize('studio.start.onlySummary', '仅有摘要记录')],
		path: [Codicon.info, localize('studio.start.path', '仅加入路径')],
		omitted: [Codicon.dash, localize('studio.start.omitted', '成功请求中未包含')],
		missing: [Codicon.question, localize('studio.start.inconclusive', '记录不足')],
	} as const;
	const result = $('.studio-start-result');
	const inputs = reviewGitInputs(record, current, observation.matches);
	const context = reviewGitContext(record, current, observation.matches);
	const versions = [...inputs, ...context];
	const binding = projectMemoryBinding(record);
	const templateSource = projectTemplateBinding(record);
	const ruleFiles = localRuleBinding(record);
	const localRules = ruleFiles && checkedRules;
	const rule = personalRuleBinding(record);
	const personalRule = rule && checkedPersonalRule;
	const originalSessionRule = sessionRuleBinding(record);
	const primary = rootRuleBinding(record);
	const changedRootFiles = typeof checkedRoot === 'object' ? checkedRoot.changed.join('、') : undefined;
	const rootRule = typeof checkedRoot === 'object' ? 'different' : checkedRoot;
	const showPrimary = primary && (primary.version !== null || rootRule !== 'same');
	const skills = projectSkillsBinding(record);
	const skillState = skills && projectSkills?.state;
	const noOriginalRules = ruleFiles?.entries.length === 0;
	const rulesLabel = localize('studio.start.rules', '本地规则');
	const rulesUnavailable = localize('studio.start.rulesUnavailable', '不可用');
	const command = slashInputBinding(record);
	const earlier = historyInputBinding(record);
	const summaries = userMemoryBinding(record);
	const hasAutomatic = !!summaries || context.length > 0 || !!binding || !!templateSource || !!ruleFiles?.entries.length || !!rule || !!originalSessionRule?.bytes || !!showPrimary;
	const { items, unverified } = reviewInputCoverage(record, current, observation.matches, inline?.matches);
	const inlineMismatch = inline && [...inline.matches.values()].some(state => state !== 'same');
	const pair = original?.ok && current?.ok && review.repository === 'same' ? { original, current } : undefined;
	const settings = pair && projectSettingsBinding(record);
	const projectSettings = settings && checkedSettings;
	const model = pair && verifiedQuestion && modelInputBinding(record);
	const team = teamInputOverview(record);
	const checkedTeam = team?.scope && team.requests.every(item => item.memberConnection && item.budget) ? teamConnections : undefined;
	const toolScope = (checkedTeam === 'same' || checkedTeam === 'windowChanged') && team?.requests.every(item => item.memberTools) ? memberPolicy : undefined;
	const memberChange = toolScope === 'rulesChanged' ? localize('studio.start.memberToolsChanged', '工具定义或规则')
		: toolScope === 'commandsChanged' ? localize('studio.start.commandsChanged', '命令审批或沙箱')
		: toolScope === 'bothChanged' ? localize('studio.start.memberBothChanged', '工具与命令设置') : undefined;
	const policy = model && toolPolicyBinding(record);
	const originalBuiltIns = policy && policy.builtIns;
	const builtInChange = originalBuiltIns && (builtIns === 'promptChanged' ? localize('studio.start.promptVersion', '基础指令')
		: builtIns === 'toolsChanged' ? localize('studio.start.toolVersions', '工具定义')
		: builtIns === 'bothChanged' ? localize('studio.start.bothVersions', '基础指令和工具定义') : undefined);
	const policyChange = toolPolicy === 'rulesChanged' ? localize('studio.start.toolRulesChanged', '内置工具规则')
		: toolPolicy === 'commandsChanged' ? localize('studio.start.commandsChanged', '命令审批或沙箱')
		: toolPolicy === 'bothChanged' ? localize('studio.start.bothPolicies', '工具规则和命令设置') : undefined;
	const modelChange = modelInput === 'modelChanged' ? localize('studio.start.modelRoute', '模型或连接')
		: modelInput === 'parametersChanged' ? localize('studio.start.modelParameters', '生成参数')
		: modelInput === 'bothChanged' ? localize('studio.start.modelBoth', '模型或连接及生成参数') : undefined;
	const exclusions: string[] = [];
	if (pair && (pair.original.untracked || pair.current.untracked)) {
		exclusions.push(localize('studio.start.untracked', '未跟踪文件未纳入。原轮次 {0} 项，当前 {1} 项。', pair.original.untracked ?? 0, pair.current.untracked ?? 0));
	}
	if (pair && (pair.original.ignored || pair.current.ignored)) {
		exclusions.push(localize('studio.start.excluded', '忽略项未纳入。原轮次 {0} 项，当前 {1} 项。', pair.original.ignored, pair.current.ignored));
	}
	const definitionChanged = commandState === 'definitionChanged';
	const changed = rootRule === 'different' || sessionRule === 'different' || skillState === 'different' || personal?.state === 'different' || history === 'different' || definitionChanged || commandState === 'different'
		|| memory === 'different' || template === 'different' || projectSettings === 'different' || localRules === 'different' || personalRule?.state === 'different'
		|| [review.repository, review.commit, review.index, review.saved, review.identity].includes('different')
		|| versions.some(item => item.state === 'different' || item.state === 'unavailable');
	const issue = review.recordedIssue ?? review.currentIssue;
	const notice = (kind: string, title: string, details: readonly string[] = []) => {
		const message = $('div', undefined, $('strong', undefined, title));
		for (const detail of details) { dom.append(message, $('small', undefined, detail)); }
		dom.append(result, $('.studio-start-notice', { 'data-kind': kind },
			renderIcon(kind === 'changed' ? Codicon.diffModified : Codicon.info), message));
	};
	if (review.repository === 'different') {
		notice('changed', localize('studio.start.moved', '仓库已更换，已停止核对。'));
	} else if (issue) {
		if (!review.recordedIssue && issue === 'dirty') {
			notice('dirty', localize('studio.start.dirty', '当前项目有未保存的编辑'));
			dom.append(result, $('p', undefined, localize('studio.start.saveFirst', '保存或撤销编辑后，可重新核对起始条件。')));
		} else {
			notice('incomplete', review.recordedIssue ? localize('studio.start.before', '原轮次 · {0}', reason(issue))
				: localize('studio.start.current', '当前项目 · {0}', reason(issue)));
		}
	} else if (changed) {
		const details = [...exclusions];
		if (review.identity === 'different' && review.saved === 'same') {
			details.unshift(localize('studio.start.identityChanged', '保存的内容一致，但跟踪文件已更换。'));
		}
		if (definitionChanged) {
			details.unshift(localize('studio.start.sameExpansion', '命令定义已变化，本次展开的文本与发送记录一致。'));
		}
		if (settings && projectSettings === 'different') {
			details.unshift(settings.present
				? localize('studio.start.settingsChanged', '配置已修改，请核对模型偏好和工具限制。')
				: localize('studio.start.settingsAdded', '当前项目已新增配置文件。'));
		}
		if (localRules === 'different') {
			details.unshift(noOriginalRules
				? localize('studio.start.firstRule', '本轮未使用本地规则，项目中已新增规则文件。')
				: localize('studio.start.rulesChanged', '本地规则文件有增减或内容变化。'));
		}
		if (changedRootFiles) {
			details.unshift(changedRootFiles.includes('/')
				? localize('studio.start.directoryRulesChanged', '适用于本轮目标的规则文件状态已变化。请核对 {0}。', changedRootFiles)
				: localize('studio.start.otherRootRulesChanged', '项目根目录下的 {0} 文件状态已变化。', changedRootFiles));
		} else if (rootRule === 'different') {
			details.unshift(primary?.version === null
				? localize('studio.start.rootRuleCreated', '项目根目录已新增 AGENT.md，旧版规则文件不再生效。')
				: localize('studio.start.rootRuleChanged', '项目根目录的 AGENT.md 已更改或移除。'));
		}
		if (sessionRule === 'different') {
			details.unshift(localize('studio.start.sessionRuleChanged', '当前会话的规则与当时不同。'));
		}
		if (personalRule?.state === 'different') {
			details.unshift(rule?.source === null
				? localize('studio.start.globalRuleAppeared', '全局规则文件状态已变化，当时未发送全局规则。')
				: localize('studio.start.personalRuleChanged', '全局规则文件与当时的版本不同。'));
		}
		if (skillState === 'different') {
			details.unshift(localize('studio.start.skillsChanged', '手动选择的项目技能与当时的版本不同。'));
		}
		notice('changed', localize('studio.start.changedLabel', '起始条件已变化'), details);
	} else if (template === 'unavailable') {
		notice('incomplete', localize('studio.start.templateMissing', '无法核对项目提示模板的来源'), exclusions);
	} else if (settings?.present && projectSettings !== 'same') {
		notice('incomplete', localize('studio.start.settingsMissing', '无法核对原来的项目配置文件'), [
			localize('studio.start.settingsPermission', '请确认配置文件仍存在且可读取。'), ...exclusions,
		]);
	} else if (settings && projectSettings !== 'same') {
		notice('incomplete', localize('studio.start.settingsUncertain', '无法确认项目是否新增了配置文件'), exclusions);
	} else if (pair && skills && (!skillState || skillState === 'unavailable')) {
		notice('incomplete', localize('studio.start.skillsMissing', '无法核对项目技能'), [
			localize('studio.start.skillsPermission', '请使用原配置档案，并确认当时选择的技能仍已启用且允许读取。'), ...exclusions,
		]);
	} else if (pair && primary && (!rootRule || rootRule === 'unavailable')) {
		notice('incomplete', primary.v === 4
			? localize('studio.start.directoryRuleMissing', '无法核对项目或目标目录的规则文件')
			: localize('studio.start.rootRuleMissing', '无法核对项目根目录的规则文件'), exclusions);
	} else if (pair && originalSessionRule && (!sessionRule || sessionRule === 'unavailable')) {
		notice('incomplete', localize('studio.start.sessionRuleMissing', '无法核对当时的会话规则'), exclusions);
	} else if (pair && rule && (!personalRule || personalRule.state === 'unavailable')) {
		notice('incomplete', localize('studio.start.personalRuleMissing', '无法核对全局规则'), [
			localize('studio.start.personalRulePermission', '请使用原配置档案，并确认规则文件仍可读取。'), ...exclusions,
		]);
	} else if (personal?.state === 'unavailable') {
		notice('incomplete', localize('studio.start.summaryMissing', '无法核对用户记忆摘要'), [
			localize('studio.start.summaryPermission', '需使用原配置档案，并允许当前项目读取用户记忆。'), ...exclusions,
		]);
	} else if (history === 'unavailable') {
		notice('incomplete', localize('studio.start.historyMissing', '无法核对当时发送的历史问答'), exclusions);
	} else if (commandState === 'unavailable') {
		notice('incomplete', localize('studio.start.commandMissing', '无法读取命令或使用原参数展开'), exclusions);
	} else if (pair && noOriginalRules && localRules !== 'same') {
		notice('incomplete', localize('studio.start.rulesUncertain', '无法确认项目是否新增了本地规则'), exclusions);
	} else if (localRules === 'unavailable') {
		notice('incomplete', localize('studio.start.rulesMissing', '无法核对原请求中的本地规则'), exclusions);
	} else if (memory === 'unavailable') {
		notice('incomplete', localize('studio.start.memoryMissing', '无法核对原先使用的项目记忆'), exclusions);
	} else if (exclusions.length) {
		notice('incomplete', localize('studio.start.excludedLabel', '无法确认同一起点'), exclusions);
	} else if ([review.commit, review.index, review.saved, review.identity].includes('unknown')) {
		notice('incomplete', localize('studio.start.incompleteLabel', '暂时无法核对全部条件'));
	} else if (checkedTeam === 'absent' || checkedTeam === 'windowChanged') {
		notice('changed', builtInChange || policyChange || memberChange || modelChange ? localize('studio.start.severalChanged', '多项请求设置与原请求不同')
			: checkedTeam === 'absent' ? localize('studio.start.teamUnavailable', '当前工作区无法匹配原成员连接')
			: localize('studio.start.teamWindowChanged', '成员的上下文窗口已变化'));
	} else if (memberChange) {
		notice('changed', builtInChange || policyChange || modelChange ? localize('studio.start.severalChanged', '多项请求设置与原请求不同')
			: localize('studio.start.memberChanged', '成员的{0}与原请求不同', memberChange));
	} else if (builtInChange) {
		notice('changed', policyChange || modelChange ? localize('studio.start.severalChanged', '多项请求设置与原请求不同')
			: localize('studio.start.builtInChange', '{0}与原请求不同', builtInChange));
	} else if (policy && policyChange && modelChange) {
		notice('changed', localize('studio.start.modelAndPolicyChanged', '模型和权限设置均与原请求不同'));
	} else if (policy && policyChange) {
		notice('changed', localize('studio.start.policyChanged', '当前权限设置与原请求不同'));
	} else if (model && modelChange) {
		notice('changed', localize('studio.start.modelChanged', '当前模型设置与原请求不同'));
	} else if (model && modelInput !== 'same') {
		notice('incomplete', localize('studio.start.modelMissing', '无法核对原请求的模型设置'));
	} else if (policy && toolPolicy !== 'same') {
		notice('incomplete', localize('studio.start.policyMissing', '无法核对原请求的权限设置'));
	} else if (originalBuiltIns && builtIns !== 'same') {
		notice('incomplete', localize('studio.start.builtInsMissing', '无法核对原请求的指令和工具定义'));
	}
	const add = (list: HTMLElement, key: string, label: string, state: keyof typeof labels, detail?: string, unavailable?: string, same?: string) => {
		const value = $('dd', { 'data-part': key, 'data-state': state });
		if (detail) { dom.append(value, $('small', undefined, detail)); }
		const [icon, text] = labels[state];
		const status = state === 'unavailable' && unavailable ? unavailable : state === 'same' && same ? same : text;
		dom.append(value, $('span', undefined, renderIcon(icon), status));
		if (key === 'personal-rule' || key === 'user-memory' || key === 'project-skills') {
			// These values receive focus after replacing their check button.
			value.setAttribute('aria-label', [label, detail, status].filter(Boolean).join(' '));
		}
		dom.append(list, $('dt', undefined, label), value);
		return value;
	};
	const delta = (from: number | string, to: number | string) => from === to ? String(from) : from + ' → ' + to;
	// A project-wide blocker has a single explanation. Avoid five identical unknown rows.
	if (pair) {
		const list = dom.append(result, $('dl'));
		add(list, 'repository', localize('studio.start.project', '本地仓库'), review.repository);
		add(list, 'commit', localize('studio.start.head', '基准提交'), review.commit,
			delta(pair.original.commit.slice(0, 8), pair.current.commit.slice(0, 8)));
		add(list, 'index', localize('studio.start.index', '暂存区内容'), review.index,
			localize('studio.start.staged', '已暂存 {0} 项', delta(pair.original.staged, pair.current.staged)));
		add(list, 'saved', localize('studio.start.saved', '已保存的改动'), review.saved,
			review.commit === 'same' ? localize('studio.start.changed', '{0} 项', delta(pair.original.changed, pair.current.changed)) : undefined);
		add(list, 'identity', localize('studio.start.identity', '跟踪文件身份'), review.identity);
		// This compares the file, not the effective model or a submitted source.
		if (settings && (settings.present || projectSettings !== 'same')) {
			const detail = !settings.present ? localize('studio.start.settingsAbsent', '本轮无')
				: record?.project?.disabled ? localize('studio.start.settingsDisabled', '原配置禁用 {0} 个工具', record.project.disabled)
				: localize('studio.start.settingsFile', '配置文件');
			add(list, 'project-settings', localize('studio.start.settings', '项目配置'), projectSettings ?? 'unknown', detail,
				localize('studio.start.settingsUnavailable', '不可用'));
		}
		// Compare the submitted request with current settings. This neither
		// identifies the backend nor restricts read-only Git inspection.
		if (model) {
			const state = modelChange ? 'different' : modelInput === 'same' || modelInput === 'unavailable' ? modelInput : 'unknown';
			const detail = modelChange ?? (state === 'same' ? localize('studio.start.modelCompared', '与原请求') : localize('studio.start.modelOriginal', '原请求'));
			add(list, 'model-input', team ? localize('studio.start.mainModel', '对话模型') : localize('studio.start.model', '模型与参数'), state,
				team && state === 'same' ? localize('studio.start.mainModelScope', '连接与生成参数') : detail, localize('studio.start.modelUnavailable', '无法核对'));
		}
		if (team) {
			const state = !checkedTeam || checkedTeam === 'unknown' ? 'unknown' : checkedTeam === 'same' ? 'same' : 'different';
			const detail = checkedTeam === 'absent' ? localize('studio.start.teamRemoved', '未匹配原连接')
				: checkedTeam === 'windowChanged' ? localize('studio.start.teamWindow', '上下文窗口')
				: localize('studio.start.teamCompared', '可选连接与窗口');
			add(list, 'team-connections', localize('studio.start.team', '成员模型'), state, detail);
			const tools = memberChange ? 'different' : toolScope === 'same' ? 'same' : 'unknown';
			add(list, 'team-tools', localize('studio.start.teamTools', '成员工具'), tools, memberChange
				?? (team.requests.some(item => item.memberTools?.commands) ? localize('studio.start.memberCommands', '含命令设置')
					: localize('studio.start.memberRules', '工具定义与规则')));
		}
		if (policy) {
			const state = policyChange ? 'different' : toolPolicy === 'same' || toolPolicy === 'unavailable' ? toolPolicy : 'unknown';
			add(list, 'tool-policy', localize('studio.start.policy', '权限设置'), state, policyChange ?? localize('studio.start.policyScope', '内置工具与命令'),
				localize('studio.start.policyUnavailable', '无法核对'));
		}
		if (originalBuiltIns) {
			const state = builtInChange ? 'different' : builtIns === 'same' ? 'same' : 'unknown';
			add(list, 'built-in-input', localize('studio.start.builtIns', '内置版本'), state,
				builtInChange || localize('studio.start.builtInScope', '指令和 {0} 项工具定义', originalBuiltIns.definitions.length));
		}
		// No rule was sent. Only surface a change or an inconclusive check,
		// and keep it out of the list of original automatic inputs.
		if (originalSessionRule?.source === null && sessionRule !== 'same') {
			add(list, 'session-rule', localize('studio.start.sessionRule', '会话规则'), sessionRule ?? 'unknown',
				localize('studio.start.noSessionRule', '当时没有会话规则'), rulesUnavailable);
		}
		if (noOriginalRules && localRules !== 'same' && (!settings || projectSettings === 'same') && (!templateSource || template === 'same')) {
			add(list, 'local-rules', rulesLabel, localRules ?? 'unknown',
				localize('studio.start.noOriginalRules', '{0} · 本轮无', '.ai-studio/rules'), rulesUnavailable);
		}
		if (earlier) {
			add(list, 'history', localize('studio.start.history', '历史问答'), history ?? 'unknown',
				localize('studio.start.historyCount', '当时发送 {0} 轮', earlier.turns), localize('studio.start.historyUnavailable', '不可用'));
		}
		if (command) {
			const kind = command.origin === 'project' ? localize('studio.start.projectCommand', '项目命令') : localize('studio.start.userCommand', '用户命令');
			const detail = definitionChanged ? localize('studio.start.commandDefinition', '命令定义')
				: commandState === 'different' ? localize('studio.start.commandMismatch', '命令版本或展开文本')
				: localize('studio.start.commandResult', '定义与展开文本');
			add(list, 'slash-command', kind, definitionChanged ? 'different' : commandState ?? 'unknown', detail,
				localize('studio.start.commandUnavailable', '不可用'));
		}
	}
	if (review.commit === 'different') {
		dom.append(result, $('p', undefined, localize('studio.start.newCommit', '暂存项数相对各自提交计算。提交已变化，无法比较保存的改动。')));
	}
	if (pair && !pair.original.sourceIdentity) {
		dom.append(result, $('p', undefined, localize('studio.start.identityMissing', '原轮次未记录跟踪文件身份。')));
	}
	if (items.length || skills) {
		const kinds = {
			file: localize('studio.start.file', '文件'),
			selection: localize('studio.start.selectionSource', '选区来源'),
			directory: localize('studio.start.directory', '文件夹'),
			paste: localize('studio.start.paste', '粘贴文本'),
			image: localize('studio.start.image', '图片'),
			excerpt: localize('studio.start.excerpt', '会话资料'),
			pdf: localize('studio.start.pdf', 'PDF'),
		};
		const heading = dom.append(result, $('h3.studio-start-note', undefined, hasAutomatic
			? localize('studio.start.manual', '手动添加的资料') : localize('studio.start.materials', '原轮次资料')));
		const references = sessions ? items.filter(item => item.kind === 'excerpt' && (item.state === 'unverified' || item.state === 'summary')) : [];
		const skillCount = skills?.entries.length ?? 0;
		const description = record?.limited ? localize('studio.start.limited', '记录不完整，仅显示已保留的资料')
			: record?.cancelled ? localize('studio.start.cancelled', '该轮已取消，无法确认发送范围')
			: localize('studio.start.versions', '有版本记录 {0} / {1}', inputs.length + references.length + submittedInlineInputs(record).length + skillCount, items.length + skillCount);
		const coverage = dom.append(heading, $('small', undefined, description));
		if (!hasAutomatic && !unverified.length) {
			dom.append(coverage, $('span.studio-start-context', undefined, unverifiedRemainder));
		}
		const files = dom.append(result, $('dl.studio-start-files'));
		for (const { ordinal, kind, state, line, endLine, bytes, prefixBytes, pdf } of items) {
			if (sessions && record?.sessionVersion && references.some(item => item.ordinal === ordinal)) {
				// The proof binds the entire selected graph. Do not assign its result
				// to an individual reference, especially when several share a source.
				if (references[0].ordinal !== ordinal) { continue; }
				const label = references.length === 1 ? localize('studio.start.sessionMaterial', '资料 {0} · {1}', ordinal,
					state === 'summary' ? localize('studio.start.sessionSummary', '会话摘要') : kinds.excerpt)
					: localize('studio.start.sessionGroup', '会话资料 × {0}', references.length);
				const value = $('dd.studio-start-sessions', { 'data-state': sessions.state });
				dom.append(value, $('small', undefined, localize('studio.start.sessionCount', '会话来源 {0} 项', record.sessionVersion.sources.length)));
				if (sessions.state === 'ready') {
					dom.append(value, $('small.studio-start-ready', undefined, localize('studio.start.sessionReady', '可核对')), sessions.button);
				} else {
					const [icon, text] = sessions.state === 'unavailable'
						? [Codicon.question, localize('studio.start.sessionsUnavailable', '引用不可用')] as const : labels[sessions.state];
					dom.append(value, $('span', undefined, renderIcon(icon), text));
				}
				dom.append(files, $('dt', undefined, label), value);
				continue;
			}
			const detail: string[] = [];
			if (pdf) {
				detail.push(formatStudioPdfRange(pdf.range));
				if (pdf.partial) { detail.push(localize('studio.start.partialPdf', '部分正文')); }
			}
			if (line) {
				const lines = endLine && endLine !== line ? line + '–' + endLine : String(line);
				detail.push(localize('studio.start.selectedLines', '第 {0} 行', lines));
			}
			if (prefixBytes) {
				detail.push(localize('studio.start.prefix', '仅发送前 {0}', exactInputSize(prefixBytes)));
			} else if (state === 'unverified') {
				detail.push(localize('studio.start.included', '已加入请求'));
			} else if (bytes) {
				detail.push(exactInputSize(bytes));
			}
			const label = pdf ? localize('studio.start.pdfSource', 'PDF 原件')
				: kind === 'file' && prefixBytes ? localize('studio.start.fileSource', '文件来源') : kinds[kind];
			const unavailable = pdf ? localize('studio.start.missingPdf', '无法读取')
				: kind === 'image' || kind === 'paste' ? localize('studio.start.missingInline', '资料不可用') : undefined;
			const row = add(files, 'input-' + (ordinal - 1), localize('studio.start.item', '资料 {0} · {1}', ordinal, label), state, detail.join(' · '), unavailable);
			if (kind === 'selection' && state === 'same' && !prefixBytes) { selectionRow = row; }
		}
		if (skills) {
			const label = localize('studio.start.projectSkills', '项目技能');
			const detail = localize('studio.start.skillsCount', '手动选择 {0} 份', skillCount);
			if (projectSkills?.state === 'ready') {
				const value = $('dd.studio-start-sessions', { 'data-part': 'project-skills', 'data-state': 'ready' },
					$('small', undefined, detail), projectSkills.button);
				dom.append(files, $('dt', undefined, label), value);
			} else {
				skillRow = add(files, 'project-skills', label, projectSkills?.state ?? 'unknown', detail, rulesUnavailable);
			}
		}
		if (inlineMismatch) {
			dom.append(result, $('p', undefined, localize('studio.start.inlineMismatch', '历史附件与发送记录不一致或已不可用。原回答已保留。')));
		}
		if (items.some(item => item.pdf && item.state === 'different')) {
			dom.append(result, $('p', undefined, localize('studio.start.pdfChanged', 'PDF 原件已变化，所选页的内容可能仍相同。请重新选择要使用的资料。')));
		} else if (inputs.some(item => item.state === 'different' && item.prefixBytes)) {
			dom.append(result, $('p', undefined, localize('studio.start.prefixChanged', '来源文件已变化，原先发送的片段可能仍相同。请重新选择需要的资料。')));
		} else if (inputs.some(item => item.state === 'different' || item.state === 'unavailable')) {
			dom.append(result, $('p', undefined, localize('studio.start.reselect', '如需继续使用已变化或无法读取的资料，请重新选择。')));
		}
	} else if (!hasAutomatic && !verifiedQuestion && !unverified.length) {
		const explanation = review.inputs === 'missing' ? localize('studio.start.inputMissing', '没有该轮的输入记录。')
			: review.inputs === 'incomplete' ? localize('studio.start.inputIncomplete', '这轮的输入记录不完整。')
			: localize('studio.start.noFiles', '原轮次没有附加资料。');
		dom.append(result, $('p.studio-start-note', undefined, $('strong', undefined, localize('studio.start.unverified', '无法核验实际输入')), '　' + explanation));
	}
	if (record && hasAutomatic) {
		dom.append(result, $('h3.studio-start-note.studio-start-automatic', undefined, rule?.source === null
			? localize('studio.start.rulesAndContext', '规则与参考资料') : localize('studio.start.automaticTitle', '自动加入的资料')));
		const list = dom.append(result, $('dl.studio-start-files'));
		if (templateSource) {
			add(list, 'project-template', localize('studio.start.template', '项目提示模板'), template ?? 'unknown',
				localize('studio.start.templateSource', '配置文件与模板'), localize('studio.start.templateUnavailable', '不可用'));
		}
		if (ruleFiles?.entries.length) {
			add(list, 'local-rules', rulesLabel, localRules ?? 'unknown',
				localize('studio.start.rulesCount', '{0} · 本轮 {1} 份', '.ai-studio/rules', ruleFiles.entries.length), rulesUnavailable);
		}
		const names = {
			rules: localize('studio.start.rule', '项目规则'),
			editor: localize('studio.start.editor', '编辑器选区'),
			retrieval: localize('studio.start.retrieved', '检索片段'),
		};
		const grouped = new Set(ruleFiles?.entries.map(entry => entry.source));
		if (primary && showPrimary) {
			if (primary.source !== null) { grouped.add(primary.source); }
			const detail = changedRootFiles ?? (primary.version === null ? localize('studio.start.noRootRule', '当时没有 AGENT.md')
				: primary.source === null ? localize('studio.start.emptyRootRule', '当时的 AGENT.md 为空')
					: localize('studio.start.rootRuleSize', 'AGENT.md · 当时发送 {0}', exactInputSize(primary.bytes)));
			add(list, 'root-rule', localize('studio.start.rootRule', '项目规则'), rootRule ?? 'unknown', detail, rulesUnavailable);
		}
		if (originalSessionRule && originalSessionRule.source !== null) {
			grouped.add(originalSessionRule.source);
			add(list, 'session-rule', localize('studio.start.sessionRule', '会话规则'), sessionRule ?? 'unknown',
				localize('studio.start.sessionRuleSize', '当时发送 {0}', exactInputSize(originalSessionRule.bytes)), rulesUnavailable);
		}
		if (rule) {
			if (rule.source !== null) { grouped.add(rule.source); }
			const title = localize('studio.start.personalRule', '全局规则');
			const detail = rule.source === null ? localize('studio.start.noGlobalRule', '当时未发送')
				: localize('studio.start.personalRuleSize', '当时发送 {0}', exactInputSize(rule.bytes));
			if (personalRule?.state === 'ready') {
				const value = $('dd', { 'data-part': 'personal-rule', 'data-state': 'ready' },
					$('small', undefined, detail), personalRule.button);
				dom.append(list, $('dt', undefined, title), value);
			} else {
				personalRuleRow = add(list, 'personal-rule', title, personalRule?.state ?? 'unknown', detail, rulesUnavailable);
			}
		}
		for (const [index, item] of context.entries()) {
			if (item.source === primary?.source) {
				if (item.state !== 'same') {
					add(list, 'context-' + index, localize('studio.start.rootRuleTracked', '规则文件的 Git 版本'), item.state, 'AGENT.md');
				}
				continue;
			}
			if (item.cursorColumn !== undefined) {
				const row = add(list, 'context-' + index, localize('studio.start.cursor', '编辑器光标'), item.state,
					localize('studio.start.cursorPosition', '第 {0} 行，第 {1} 列 · 未发送选区', item.line, item.cursorColumn),
					localize('studio.start.cursorMissing', '无法核对原位置'), localize('studio.start.cursorSame', '版本一致'));
				row.classList.add('studio-start-cursor');
				continue;
			}
			// Keep original ordinals even when an earlier rule has no receipt.
			const peers = record.sources.filter((source, index) => source.kind === item.kind && index !== templateSource?.source && !grouped.has(index));
			const ordinal = peers.indexOf(record.sources[item.source]) + 1;
			const label = peers.length > 1 ? localize('studio.start.numbered', '{0} {1}', names[item.kind], ordinal) : names[item.kind];
			const lines = item.line === item.endLine ? String(item.line) : item.line + '–' + item.endLine;
			const detail = localize('studio.start.selectedLines', '第 {0} 行', lines);
			add(list, 'context-' + index, label, item.state, item.truncated ? localize('studio.start.editorPrefix', '{0} · 仅发送开头', detail) : detail);
		}
		if (summaries) {
			const title = localize('studio.start.summaryTitle', '用户记忆摘要');
			const detail = localize('studio.start.summaryCount', '当时发送 {0} 条', summaries.count);
			if (personal?.state === 'ready') {
				const value = $('dd.studio-start-sessions', { 'data-part': 'user-memory', 'data-state': 'ready' },
					$('small', undefined, detail), personal.button);
				dom.append(list, $('dt', undefined, title), value);
			} else {
				summaryRow = add(list, 'user-memory', title, personal?.state ?? 'unknown', detail, localize('studio.start.summaryUnavailable', '不可用'));
			}
		}
		if (binding) {
			add(list, 'project-memory', localize('studio.start.memory', '项目记忆'), memory ?? 'unknown',
				localize('studio.start.memoryCount', '当时发送 {0} 条', binding.count), localize('studio.start.memoryUnavailable', '不可用'));
		}
		if (context.some(item => item.cursorColumn !== undefined && item.state === 'different')) {
			dom.append(result, $('p', undefined, localize('studio.start.cursorChanged', '文件版本已变化，无法定位原光标。')));
		}
		if (template === 'different' || context.some(item => item.cursorColumn === undefined && item.state === 'different')) {
			dom.append(result, $('p', undefined, localize('studio.start.contextChanged', '来源文件已变化，原先发送的内容可能仍相同。')));
		}
	}
	if (team) {
		const count = localize('studio.start.teamTasks', '{0} 个成员任务，{1} 个子代理', team.tasks, team.children);
		const tasks = team.limited ? localize('studio.start.partialTeam', '留存记录中有 {0}。', count) : localize('studio.start.originalTeam', '本轮有 {0}。', count);
		const { global, project, session, unverified } = team.rules;
		const counts = [
			global && localize('studio.start.teamGlobalRules', '全局规则 {0} 次', global),
			project && localize('studio.start.teamProjectRules', '项目规则 {0} 次', project),
			session && localize('studio.start.teamSessionRules', '会话规则 {0} 次', session),
			team.included && localize('studio.start.teamRules', '共同规则 {0} 次', team.included),
		].filter(Boolean);
		const rules = counts.length ? localize('studio.start.teamSent', '已提交{0}。', counts.join('、')) : '';
		const pending = unverified ? localize('studio.start.teamRulesUnknown', '有 {0} 次请求的规则未完全核验。', unverified) : '';
		const tools = toolScope === 'same' || memberChange
			? localize('studio.start.teamToolCheck', '未核对成员的生成参数、单次审批和执行结果。')
			: localize('studio.start.teamToolMissing', '无法核对全部成员的工具与权限。未核对成员生成参数和执行结果。');
		dom.append(result, $('small.studio-start-context', { 'data-part': 'team-requests' }, tasks + rules + pending + tools));
	}
	if (unverified.length) {
		showUnverifiedContext(result, unverified, contextDetails);
	} else if (!team && !items.length && !skills && verifiedQuestion && !hasAutomatic) {
		dom.append(result, $('small.studio-start-context', undefined, unverifiedRemainder));
	}
	dom.reset(parent, result);
	if (isVerifiableStart(original) && isVerifiableStart(current) && equals(original, current)
		&& (!earlier || history === 'same')
		&& (!summaries || personal?.state === 'same' || personal?.state === 'ready')
		// Git details alone need no personal access if no global rule was sent.
		&& (!rule || personalRule?.state === 'same' || rule.source === null && personalRule?.state === 'ready')
		&& (!originalSessionRule || sessionRule === 'same')
		&& (!primary || rootRule === 'same')
		&& (!skills || skillState === 'same')
		&& (!command || commandState === 'same') && (!binding || memory === 'same') && (!templateSource || template === 'same')
		&& (!settings || projectSettings === 'same') && (!ruleFiles || localRules === 'same') && !inlineMismatch
		&& (!sessions || sessions.state === 'same' || sessions.state === 'ready') && versions.every(input => input.state === 'same')) { return { expected: original, summaryRow, personalRuleRow, skillRow, selectionRow }; }
	return { expected: undefined, summaryRow, personalRuleRow, skillRow, selectionRow: undefined };
}

/** Construct only the review surface. The controller owns all reads,
 * cancellation, disclosure state and invalidation of previous observations. */
export function createStartReviewView(container: HTMLElement, turn: number, canCheck: boolean, readRecord: () => InputRecord | undefined) {
	const name = localize('studio.start.title', '第 {0} 轮的起始条件', turn);
	const dialog = dom.append(container, $<HTMLDialogElement>('dialog.studio-start-review', { 'aria-label': name }));
	const top = dom.append(dialog, $('header'));
	const close = $<HTMLButtonElement>('button', { type: 'button', 'aria-label': localize('studio.start.close', '关闭核对') }, renderIcon(Codicon.close));
	const refresh = $<HTMLButtonElement>('button.studio-start-refresh', { type: 'button' }, renderIcon(Codicon.refresh), localize('studio.start.refresh', '重新核对'));
	dom.append(top, $('span', undefined, localize('studio.start.label', '隔离比较 · 只读')));
	if (canCheck) { dom.append(top, refresh); }
	dom.append(top, close);
	const heading = dom.append(dialog, $('.studio-start-heading', undefined, $('h2', undefined, name)));
	const question = $('span.studio-start-question', { 'data-part': 'question', role: 'status' });
	const showQuestion = (state: ReturnType<QuestionCheck>) => {
		const same = state === 'same';
		const command = slashInputBinding(readRecord());
		const status = command
			? same ? localize('studio.question.sameCommand', '命令原文与记录一致')
				: state === 'different' ? localize('studio.question.differentCommand', '命令原文或选择已变化')
				: localize('studio.question.unknownCommand', '无法核对命令原文')
			: same ? localize('studio.question.same', '本轮提问与请求一致')
				: state === 'different' ? localize('studio.question.different', '本轮提问已变化')
				: localize('studio.question.unknown', '本轮提问 · 无法核对');
		question.dataset.state = state;
		dom.reset(question, renderIcon(same ? Codicon.check : Codicon.warning), $('span', undefined, status));
		dom.append(heading, question);
	};
	const body = dom.append(dialog, $('div.studio-start-body', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }));
	const checkSessions = $<HTMLButtonElement>('button.studio-start-check-sessions', {
		type: 'button', title: localize('studio.start.sessionReadHint', '从当前项目读取引用的会话，在本机核对。不会发送消息。'),
	}, localize('studio.start.sessionRead', '核对引用内容'));
	const checkPersonal = $<HTMLButtonElement>('button.studio-start-check-memory', {
		type: 'button', title: localize('studio.start.summaryHint', '在本机读取用户记忆文件，只核对名称、类型与说明。不会发送请求。'),
	}, localize('studio.start.summaryAction', '核对记忆摘要'));
	const checkPersonalRule = $<HTMLButtonElement>('button.studio-start-check-personal-rule', {
		type: 'button', title: localize('studio.start.personalRuleHint', '仅在本机核对当时使用的全局规则。不会发送请求。'),
	}, localize('studio.start.personalRuleAction', '核对全局规则'));
	const checkSkills = $<HTMLButtonElement>('button.studio-start-check-skills', {
		type: 'button', title: localize('studio.start.skillsHint', '仅在本机读取当时手动选择的项目技能文件。不会运行技能或发送请求。'),
	}, localize('studio.start.skillsAction', '核对项目技能'));
	const selectionPanel = $('.studio-selection-difference', { id: generateUuid(), role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
	const compareLabel = localize('studio.selection.compare', '对比当前选区');
	const compareSelection = $<HTMLButtonElement>('button.studio-start-compare', {
		type: 'button', 'aria-expanded': 'false', 'aria-controls': selectionPanel.id, 'aria-label': compareLabel,
		title: localize('studio.selection.hint', '用编辑器里的当前选区对比同一文件的原选区，不发送代码。'),
	}, compareLabel, renderIcon(Codicon.chevronRight));
	const disclosure = dom.append(dialog, $('section.studio-start-disclosure'));
	const panel = $('.studio-start-contents', { id: generateUuid(), role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
	const caption = $('small');
	const inspect = dom.append(disclosure, $<HTMLButtonElement>('button.studio-start-inspect', {
		type: 'button', 'aria-expanded': 'false', 'aria-controls': panel.id,
	}, renderIcon(Codicon.gitCompare),
	$('span.studio-start-inspect-summary', undefined, $('span', undefined, localize('studio.start.inspect', '对比暂存区和磁盘')), caption),
	renderIcon(Codicon.chevronRight)));
	dom.append(disclosure, panel);
	const record = readRecord();
	const userCommand = slashInputBinding(record)?.origin === 'user';
	const rule = personalRuleBinding(record);
	const memory = userMemoryBinding(record);
	const limits = userCommand
		? localize('studio.start.commandLimits', '仅在本机核对当前项目和用户命令。')
		: rule ? localize('studio.start.localCheck', '仅在本机核对。') : localize('studio.start.limits', '仅在本机核对当前项目。');
	if (rule?.source === null) {
		checkPersonalRule.title = localize('studio.start.globalFileStatusHint', '仅在本机核对全局规则文件是否存在、是否为空，不读取规则正文。');
		checkPersonalRule.textContent = localize('studio.start.globalFileStatus', '核对文件状态');
	}
	const personalLimits = rule?.source === null
		? memory ? localize('studio.start.globalStatusMemory', '按需检查记忆摘要和文件状态，不读取规则正文。')
			: localize('studio.start.globalStatusOnly', '按需检查文件状态，不读取规则正文。')
		: rule ? memory ? localize('studio.start.personalLimits', '点击后才读取对应文件。')
			: localize('studio.start.personalRuleLimits', '点击「核对全局规则」后才读取文件。')
		: memory ? localize('studio.start.summaryLimits', '点击「核对记忆摘要」后，才会读取本机用户记忆文件。') : '';
	const skillLimits = projectSkillsBinding(record) ? localize('studio.start.skillLimits', '点击核对后才读取技能文件。') : '';
	dom.append(dialog, $('footer', undefined, $('span', undefined, limits + personalLimits + skillLimits),
		$('span', undefined, localize('studio.start.local', '仅核对，未创建工作树或还原代码。'))));
	return { dialog, close, refresh, question, showQuestion, body, checkSessions, checkPersonal, checkPersonalRule, checkSkills, compareSelection, selectionPanel, disclosure, panel, caption, inspect, userCommand };
}
