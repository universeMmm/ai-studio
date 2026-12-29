/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ExpectedError } from '../../../base/common/errors.js';
import { type TeamChoice, teamRequest } from './modelTeam.js';

type NamedModel = Pick<TeamChoice, 'name' | 'modelId'>;

interface Order<T extends NamedModel> {
	name: string;
	prompt: string;
	choices: readonly T[];
	/** A collective workflow addressed to the selected members, not their workers. */
	direction?: string;
}

const introduction = /^(?:请\s*)?(?:让|用(?!户|途|法|例|于|来))\s*/u;
const discussion = /[?？]|(?:吗|呢|么|如何|怎么样|这种情况|这样的功能|示例|示范|例子|为例|举例|请勿执行|不要执行|不用执行|先别执行|仅讨论)[ \t]*(?:[,，、;；。！!\r\n\u2028\u2029]|$)/u;
const currentModel = /^(?:请\s*)?你\s*(?:来\s*)?(?=负责(?!的))/u;
const connector = /^(?:然后|接着|随后|之后|最后|同时|再)\s*(?:由\s*)?/u;
const action = /(?:负责|实现|开发|编写|撰写|完成|执行|处理|生成|设计|构建|修改|修复|重构|审查|评审|检查|验证|测试|部署|整理|做|干|写)(?!版|助手)/u;
const startsAction = new RegExp('^' + action.source, 'u');
const lineBreak = /\r\n?|[\n\u2028\u2029]/u;
const separator = /[,，、;；。]\s*|\r\n?|[\n\u2028\u2029]/gu;
const together = /一起(?:协作)?|协作/u;
const sharedTags = /^\[@[^\]\r\n\u2028\u2029]+\][ \t]*\[@/u;
const numberedModel = /^模型\s*(?:[a-zA-Z0-9][a-zA-Z0-9_.-]*|[一二三四五六七八甲乙丙丁戊己庚辛])\s*/u;
const invalid = () => new ExpectedError('请按“[@模型配置名] 任务”每行填写一项，写明每个模型的完整名称和任务。');

// Keep offsets into the original draft. Punctuation and verbs inside a
// single-line code span cannot end a clause or select another deployment.
function prose(text: string): string {
	return text.replace(/`[^`\r\n\u2028\u2029]+`/gu, code => '\0'.repeat(code.length));
}

/** The composer has no model catalog. This check only preserves the user's
 * submit gesture. A positive result never selects a provider on its own. */
export function isTeamAssignment(text: string): boolean {
	text = splitTeamRules(text).task;
	const prefixed = teamRequest(text);
	const task = prefixed ?? text.trim();
	// Explicit roster tags are the user's command. Their shared prompt may
	// contain quoted UI text, code, a question, or several paragraphs.
	if (sharedTags.test(task)) { return true; }
	if (/``|~~~|^[ \t]*>/mu.test(task)) { return false; }
	if (task.startsWith('[@')) { return !/^\[@[^\]\r\n]+\]\(/u.test(task); }
	if (task.startsWith('[')) { return false; } // Existing [role] pipeline.
	const self = currentModel.test(task);
	const imperative = prefixed !== undefined || introduction.test(task) || self;
	if (!imperative && !numberedModel.test(task)) { return false; }
	const visible = prose(task);
	if (discussion.test(visible) || /[“”「」『』‘’"`]/u.test(visible)) { return false; }
	if (imperative) {
		if (self && !visible.split(separator).slice(1).some(part => part.search(action) > 0)) { return false; }
		const code = task.indexOf('`');
		return [visible.search(action), visible.search(together)].some(index => index >= 0 && (code < 0 || index < code));
	}
	// Without an imperative, accept only parallel, explicit numbered clauses.
	if (task.includes('`')) { return false; }
	const parts = task.replace(/[。！!]$/u, '').split(separator);
	return parts.length > 1 && parts.every(part => {
		const line = part.trim().replace(connector, '');
		const prefix = numberedModel.exec(line);
		return !!prefix && startsAction.test(line.slice(prefix[0].length));
	});
}

function order<T extends NamedModel>(name: string, prompt: string, models: readonly T[], visible = prompt): Order<T> {
	if (!name || name.length > 256 || name !== name.trim() || /[\[\]\p{Cc}\p{Cf}]|:\/\//u.test(name)
		|| !prompt || visible.includes('[@')) { throw invalid(); }
	return { name, prompt, choices: models.filter(model => model.name === name || model.modelId === name) };
}

// Unknown models must stay in the list so the caller can reject the entire
// request. An ordinary noun or programming language alone is not a model cue.
function modelLike(name: string): boolean {
	return /^(?:模型\s*\S|model[\s_-]?\w|claude|gpt|chatgpt|gemini|deepseek|qwen|llama|grok|glm|豆包|千问)/iu.test(name);
}

// A shared prompt can quote assignments or contain code with its own commas.
// Keep these opaque when checking for a second, independent instruction.
function sharedProse(text: string, keepOffsets = false): string {
	return text.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\r\n]*`|“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|"[^"\r\n]*"|'[^'\r\n]*'|^[ \t]*>.*$/gmu, value => keepOffsets ? '\0'.repeat(value.length) : '\0');
}

/** A greeting or a request to discuss a plan must not trigger the planner's
 * first-task reminder. Ignore examples and UI copy embedded in a real goal. */
export function canSubmitTeamDraft(text: string): boolean {
	const draft = text.trim();
	if (!draft || /^[\/@]/u.test(draft)) { return false; }
	const visible = sharedProse(draft);
	if (/^(?:你好[呀啊]?|您好|在吗|谢谢[你啦]?|多谢|辛苦了|收到|好的|hi|hello|thanks|thank you)[\s!！。.?？]*$/iu.test(visible)) { return false; }
	if (/(?:仅|只)(?:需|想|要)?(?:讨论|聊聊|给出?方案|做规划|回答问题)|(?:请勿|不要|不用|先别|暂不|无需|别再)(?:给其他模型)?(?:派发|分派|委派|分发任务|分配任务|启动团队|调用其他模型|执行(?=[\s，,。；;！!]|$))/u.test(visible)
		|| /\b(?:(?:do not|don't|never)\s+(?:delegate|dispatch|assign tasks)|(?:discussion|plan) only)\b/iu.test(visible)) { return false; }
	// Explicit tags can intentionally assign a question to a named model.
	if (draft.startsWith('[@') || teamRequest(draft) !== undefined) { return true; }
	return /[^\s\0]/u.test(visible) && !/(?:[?？]|[吗呢][。！!]?)$/u.test(visible);
}

/** Only the submitted message can supply a shared rule block. Neither a
 * coordinator tool argument nor an attachment can cause a broadcast. */
const ruleHeader = /(?:[\r\n\u2028\u2029][ \t]*规则|[。；;，,\r\n\u2028\u2029][ \t]*(?:(?:共同|统一|共享|协作|团队)规则|共同要求|统一要求|(?:请)?[把将]以下规则(?:分发|发送|转发)给(?:其他|各个|所有|所有参与的)模型))[ \t]*[：:]/u;

export function splitTeamRules(text: string): { task: string; rules?: string } {
	if (!ruleHeader.test(text)) { return { task: text }; }
	const visible = sharedProse(text, true);
	const marker = ruleHeader.exec(visible);
	if (!marker) { return { task: text }; }
	// A question or example after the apparent rules still describes the
	// whole sentence. Do not promote its imperative-looking prefix to a job.
	if (!text.trimStart().startsWith('[@') && teamRequest(text) === undefined
		&& discussion.test(visible.slice(marker.index))) {
		return { task: text };
	}
	return { task: text.slice(0, marker.index).trimEnd(), rules: text.slice(marker.index + marker[0].length).trim() };
}

export function validateTeamRules(rules: string, models: readonly NamedModel[]): void {
	if (!rules || rules.length > 4096) { throw new ExpectedError('请在共同规则后填写 1 至 4096 个字符。'); }
	const visible = sharedProse(rules);
	const known = new Set(models.flatMap(model => [model.name, model.modelId]).filter(Boolean));
	const clauses = visible.replace(/^[ \t]*(?:[-*+]|\d+[.、)])[ \t]*/gmu, '').replace(/(?:另外|还请|还要|并且|以及|此外)\s*(?=让|请|由|模型)/gu, '，');
	if (ruleHeader.test(visible) || visible.includes('[@') || /^[ \t]*\[[^\]\r\n]+\](?!\()/mu.test(clauses)
		|| hasSeparateOrder(clauses, known) || clauses.split(separator).some(part => {
			// Both “测试交给 GPT” and “GPT：测试” are new jobs, not rules
			// to be shared with the models already named above the header.
			const label = part.trim().replace(connector, '').replace(introduction, '');
			const recipient = /交给\s*(.+)$/u.exec(label)?.[1] ?? /^([^：:]+)[：:]/u.exec(label)?.[1];
			if (recipient && (known.has(recipient.trim()) || recipient.trim() === '你' || modelLike(recipient.trim()))) { return true; }
			const head = part.split(together, 2);
			return head.length === 2 && head[0].replace(introduction, '').split(/[和与]/u).some(name => known.has(name.trim()) || modelLike(name.trim()));
		})) {
		throw new ExpectedError('请先写完各模型的任务，在最后一个“共同规则：”下填写所有成员都要遵守的要求。');
	}
}

function hasSeparateOrder(text: string, known: ReadonlySet<string>): boolean {
	const names = [...known].sort((a, b) => b.length - a.length);
	// "然后让 Gemini 写文档" is a new clause even without a leading comma.
	return text.replace(/然后|接着|随后|最后|同时|再让/gu, '，$&').split(separator).some(part => {
		const { name, prompt } = clause(part, names, false);
		if (!prompt) { return false; }
		// A familiar prefix alone ("GPT 的测试结果") is not an addressee.
		return known.has(name) || numberedModel.exec(name)?.[0] === name
			|| modelLike(name) && /^(?:豆包|千问|[\w.-]+(?:[ \t]+[\w.-]+)*)$/u.test(name);
	});
}

/** Several names followed by a single shared instruction. Explicit tags
 * must be on one line so separate [@name] tasks keep their own prompts. */
export function parseTeamCoordination<T extends NamedModel>(text: string, models: readonly T[]) {
	text = splitTeamRules(text).task;
	const prefixed = teamRequest(text);
	const task = prefixed ?? text.trim();
	const tagged = sharedTags.test(task);
	if (!tagged && (!together.test(task) || task.startsWith('[') || prefixed === undefined && !introduction.test(task))) { return; }
	const direct = isTeamAssignment(text);
	if (!direct && prefixed === undefined) { return; }
	const invalidGroup = () => new ExpectedError('请点名 2 至 8 个不同的模型，并在“一起”或“协作”后写下共同任务。');
	const known = new Set(models.flatMap(model => [model.name, model.modelId]).filter(Boolean));
	let names: string[] = [];
	let body: string;
	if (tagged) {
		let tail = task;
		for (let tag; (tag = /^\[@([^\]\r\n\u2028\u2029]+)\][ \t]*/u.exec(tail));) {
			names.push(tag[1]);
			tail = tail.slice(tag[0].length);
		}
		const marker = together.exec(tail);
		if (!marker || marker.index !== 0) { throw invalidGroup(); }
		body = tail.slice(marker[0].length);
	} else {
		const marker = together.exec(prose(task));
		if (!marker) { return; }
		const head = task.slice(0, marker.index).trim().replace(introduction, '');
		if (lineBreak.test(head)) { return; }
		names = head.split(/[和与、,，]/u).map(name => name.trim());
		// "让 Claude 写协作指南" already has an action. Keep it in the
		// per-model parser, even when another order follows on the same line.
		if (!names.some(name => known.has(name) || modelLike(name)) || names.some(name => !known.has(name) && action.test(name))) { return; }
		// Do not silently split a saved alias into two different deployments.
		if ([...known].some(name => /[和与、,，]/u.test(name) && head.includes(name))) { throw invalidGroup(); }
		body = task.slice(marker.index + marker[0].length);
	}
	const coordination = body.trim().replace(/^[:：]\s*/u, '');
	const visible = sharedProse(coordination);
	if (!direct || names.length < 2 || names.length > 8 || new Set(names).size !== names.length
		|| /^[ \t]*\[[^\]\r\n]+\](?!\()/mu.test(visible)
		|| !/[\p{L}\p{N}]/u.test(coordination) || /^(?:一起|协作|完成|实现|做|写)[。！!]*$/u.test(coordination)) {
		throw invalidGroup();
	}
	if (hasSeparateOrder(visible, known)) {
		throw new ExpectedError('共同任务中不能追加单独分工。请拆成两条消息，或按“[@模型配置名] 任务”逐行分配。');
	}
	return { orders: names.map(name => order(name, coordination, models, visible)), coordination };
}

function clause(part: string, names: readonly string[], first: boolean) {
	const raw = part.trim();
	const line = (first ? raw : raw.replace(connector, '')).replace(introduction, '');
	// Match a complete name followed immediately by an action. This permits
	// spaces and verbs inside a saved alias without guessing a shorter ID.
	let match: { name: string; prompt: string } | undefined;
	for (const candidate of raw === line ? [line] : [raw, line]) {
		for (const name of names) {
			if (candidate.startsWith(name)) {
				const prompt = candidate.slice(name.length).trimStart();
				if (startsAction.test(prompt)) {
					// A connector can itself be part of a second saved alias.
					if (match) { throw invalid(); }
					match = { name, prompt };
					break;
				}
			}
		}
	}
	if (match) { return match; }
	const boundary = prose(line).slice(1, 259).search(action);
	if (boundary < 0) { return { name: line, prompt: '' }; }
	return { name: line.slice(0, boundary + 1).trimEnd(), prompt: line.slice(boundary + 1) };
}

function naturalClauses(task: string, names: readonly string[]) {
	const clauses: { name: string; prompt: string }[] = [];
	let start = 0;
	let delimiter = '';
	const append = (end: number) => {
		const part = task.slice(start, end);
		const previous = clauses.at(-1);
		const detail = prose(part.trim());
		// Only merge an explicit noun list. Even an unknown alias followed by
		// an action must be validated as its own assignment or rejected.
		if (previous?.prompt && /^[,，]/u.test(delimiter) && !lineBreak.test(delimiter) && /^(?:包括|包含|涵盖)\s*[\p{Script=Han}\0]+$/u.test(detail)
			&& !action.test(detail) && !/让|交给|模型|由|分配|委派|跑/u.test(detail) && !names.some(name => detail.includes(name))) {
			previous.prompt += delimiter + part.trimEnd();
		} else {
			clauses.push(clause(part, names, !clauses.length));
		}
	};
	task = task.replace(/[。！!]$/u, '');
	for (const match of prose(task).matchAll(separator)) {
		append(match.index);
		delimiter = match[0];
		start = match.index + delimiter.length;
	}
	append(task.length);
	return clauses;
}

/** Consume the whole draft or none of it. Only exact catalog names and model
 * IDs participate in selection. Duplicates require a choice in the host. */
export function parseTeamAssignment<T extends NamedModel>(text: string, models: readonly T[], currentName?: string): Order<T>[] | undefined {
	text = splitTeamRules(text).task;
	if (parseTeamCoordination(text, models)) { return; }
	const prefixed = teamRequest(text);
	const task = prefixed ?? text.trim();
	const direct = isTeamAssignment(text);
	if (!direct && (!prefixed || task.startsWith('['))) { return; }
	if (task.startsWith('[@')) {
		return task.split(lineBreak).filter(line => line.trim()).map(line => {
			const match = /^\[@([^\]]+)\](.*)$/u.exec(line.trim());
			if (!match) { throw invalid(); }
			return order(match[1], match[2].trim(), models);
		});
	}

	const names = [...new Set(models.flatMap(model => [model.name, model.modelId]).filter(Boolean))].sort((a, b) => b.length - a.length);
	// “你负责后端，GPT 做测试” refers to the current chat connection.
	// Only an independently named second participant enables this syntax.
	const self = currentModel.test(task);
	const clauses = naturalClauses(self ? task.replace(currentModel, '你') : task, names);
	// "团队：Claude 和 GPT" lacks a shared instruction. Its conjunction is
	// not a per-model clause separator, so check the first name explicitly.
	if (prefixed !== undefined && clauses.some(({ name }) => !names.includes(name)
		&& /[和与]/u.test(name) && names.includes(name.split(/[和与]/u, 1)[0].trim()))) { throw invalid(); }
	if (!direct) {
		// A generic team request can use a preset. A question, example or
		// incomplete order naming members must never go to a different team.
		if (clauses.some(({ name }) => names.includes(name))) { throw invalid(); }
		return;
	}
	if (!clauses.slice(self ? 1 : 0).some(({ name }) => names.includes(name) || modelLike(name))) { return; }
	return clauses.map(({ name, prompt }, index) => {
		if (/^(?:负责|实现|编写|撰写|做|干|写)\s*(?:[,，]|$)/u.test(prompt)) { throw invalid(); }
		// A missing separator must not send a second member's task to the first.
		const visible = prose(prompt);
		const next = /(?:然后|接着|随后|之后|最后|同时|再让|交给|让)\s*(.+)$/u.exec(visible);
		if (next && next[1].search(action) > 0) { throw invalid(); }
		for (const other of names) {
			for (let index = visible.indexOf(other, 1); index >= 0; index = visible.indexOf(other, index + other.length)) {
				if (startsAction.test(visible.slice(index + other.length).trimStart())) { throw invalid(); }
			}
		}
		const result = order(name, prompt, models);
		if (self && index === 0) {
			if (name !== '你') { throw invalid(); }
			// A model with the ID or display name "你" must not intercept a
			// reference to the active model. The tagged syntax stays literal.
			return { ...result, choices: models.filter(candidate => candidate.name === currentName) };
		}
		return result;
	});
}

/** Only recognize a trailing collective research instruction. Never copy an
 * arbitrary final clause, quoted example, file, or unrecognized task to the
 * other members. Free-form shared rules still need their explicit heading. */
function takeResearchDirection(parts: string[]): string | undefined {
	if (parts.length < 3) { return; }
	const compact = (text: string) => text.replace(/[ \t]/gu, '');
	const last = compact(parts[parts.length - 1]);
	const sequence = /^(?:再|接着|然后|随后|最后)?(?:(?:按顺序|按序|依次|逐项|串行)(?:提交|执行|进行|审批)?(?:修改|改动|写入)(?:和|与|及)测试|(?:修改|改动|写入)(?:和|与|及)测试(?:按顺序|按序|依次|逐项|串行)(?:提交|执行|审批))$/u;
	const index = parts.length - (sequence.test(last) ? 2 : 1);
	if (index < 2) { return; }
	const request = compact(parts[index]);
	const each = /^(?:请)?(?:(?:你们|每(?:个|位)(?:模型|成员)|各(?:个)?(?:模型|成员))(?:都|各自|分别|各)?|各自|分别)(?:先)?/u;
	const task = request.replace(each, '');
	if (task === request) { return; }
	const worker = /^(?:开|派|派出|开启|启动|调用|分派|创建|使用|安排|让)(?:[一二两三四五六七八九十1-9]个?)?子代理/u;
	const work = task.replace(worker, '');
	const spawnOnly = work !== task && !work;
	const parallelResearch = /^(?:并行|并发|同时)(?:进行|开展|做)?(?:只读)?(?:调研|研究|调查|分析|检查)$/u;
	if (!spawnOnly && !parallelResearch.test(work)) { return; }
	return parts.splice(index).join('，');
}

/** Only the explicit team mode treats a bare model name as an addressee.
 * Returning undefined permits automatic distribution of a project goal, so
 * never drop an incomplete clause or an unknown recipient from a mixed list. */
export function parseTeamModeAssignment<T extends NamedModel>(text: string, models: readonly T[], currentName?: string, roleOf?: (model: T) => string | undefined): Order<T>[] | undefined {
	const draft = splitTeamRules(text);
	const task = (teamRequest(draft.task) ?? draft.task.trim()).replace(/[。！!]$/u, '');
	if (task.startsWith('[')) {
		const orders = parseTeamAssignment(draft.task, models, currentName);
		if (orders?.some(item => !item.choices.length)) { throw invalid(); }
		if (orders && draft.rules !== undefined) { validateTeamRules(draft.rules, models); }
		return orders;
	}
	if (parseTeamCoordination(draft.task, models)) { return; }

	const names = [...new Set(['你', ...models.flatMap(model => [model.name, model.modelId]).filter(Boolean)])].sort((a, b) => b.length - a.length);
	const visible = sharedProse(task, true);
	const parts: string[] = [];
	let start = 0;
	for (const match of visible.matchAll(separator)) {
		parts.push(task.slice(start, match.index).trim());
		start = match.index + match[0].length;
	}
	parts.push(task.slice(start).trim());

	const direction = takeResearchDirection(parts);
	const orders: Order<T>[] = [];
	for (const part of parts) {
		const raw = part.replace(connector, '');
		const line = raw.replace(introduction, '').replace(currentModel, '你').replace(/^(?:请\s*由?|由)\s*/u, '');
		let match: { name: string; prompt: string } | undefined;
		for (const candidate of part === line ? [part] : [part, line]) {
			const name = names.find(name => candidate.startsWith(name));
			if (!name) { continue; }
			const tail = candidate.slice(name.length).trimStart();
			if (!startsAction.test(tail) && !/^[：:]/u.test(tail)) { continue; }
			if (match) { throw invalid(); } // The connector is also part of an alias.
			match = { name, prompt: tail.replace(/^[：:]\s*/u, '') };
		}

		const address = sharedProse(raw, true);
		// Only a leading role label is an address. A mention of e.g. 测试
		// elsewhere in the goal must still allow the planner to choose.
		const label = /^([^：:]+)[：:](?!\/\/)/u.exec(raw);
		const role = label?.[1].trim();
		const recipients = role && roleOf ? models.filter(model => roleOf(model) === role) : [];
		if (label && role && recipients.length) {
			if (match && match.name !== role || role === '你') { throw invalid(); }
			match = { name: role, prompt: raw.slice(label[0].length).trim() };
		}
		const reverse = address.indexOf('交给');
		if (reverse >= 0) {
			if (match || address.indexOf('交给', reverse + 2) >= 0) { throw invalid(); }
			match = { name: raw.slice(reverse + 2).trim(), prompt: raw.slice(0, reverse).trim().replace(/^(?:请\s*)?[把将]\s*/u, '') };
		}
		if (!match) {
			// Unknown explicit names must not silently become an all-member task.
			const head = sharedProse(line);
			const { name, prompt } = clause(head, [], true);
			if (names.some(name => name !== '你' && head.startsWith(name))
				|| modelLike(head) && (action.test(head) || /[：:]/u.test(head))
				|| /^[^：:]+负责(?!的)/u.test(head)
				|| prompt && !/^用/u.test(raw) && (/^[\w.-]+(?:[ \t]+[\w.-]+)*$/u.test(name) || /(?:助手|代理|智能体)$/u.test(name))
				|| /^[^：:]{1,32}[：:](?!\/\/)/u.test(head) && !/^(?:目标|任务|需求|背景|说明|注意|要求)[：:]/u.test(head)) {
				throw invalid();
			}
			continue;
		}

		const { name, prompt } = match;
		const body = sharedProse(prompt);
		if (!/[^\s\p{Cc}\p{Cf}]/u.test(prompt) || /^(?:负责|实现|编写|撰写|做|干|写)$/u.test(prompt)
			|| /(?:然后|接着|随后|之后|最后|同时|再让|让)\s*.+(?:负责|做|干|写)/u.test(body)
			|| /(?:[^用\s]\s+|[和与])[\w.-]+\s*(?:负责|做|干|写|[：:](?!\/\/))/u.test(body)
			|| names.some(other => {
				for (let index = body.indexOf(other); index >= 0; index = body.indexOf(other, index + other.length)) {
					const tail = body.slice(index + other.length).trimStart();
					if (startsAction.test(tail) || /^[：:]/u.test(tail)) { return true; }
				}
				return false;
			})) { throw invalid(); }
		const result = order(name, prompt, models, body);
		if (recipients.length) {
			if (result.choices.some(model => !recipients.includes(model))) {
				throw new ExpectedError('职责与其他模型的名称冲突，请用“[@模型配置名] 任务”明确指定。');
			}
			result.choices = recipients;
		}
		if (name === '你') {
			result.choices = models.filter(model => model.name === currentName);
			if (!result.choices.length) { throw new ExpectedError('无法确认当前对话模型的连接，请核对模型后重新发送。'); }
		} else if (!result.choices.length) {
			throw new ExpectedError('找不到模型“' + name + '”。请核对模型配置名称或模型 ID。');
		}
		orders.push(result);
	}
	if (!orders.length) { return; }
	if (orders.length !== parts.length || discussion.test(visible)) { throw invalid(); }
	if (draft.rules !== undefined) { validateTeamRules(draft.rules, models); }
	if (direction) {
		for (const order of orders) { order.direction = direction; }
	}
	return orders;
}
