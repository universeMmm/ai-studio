/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { LcsDiff } from '../../../../base/common/diff/diff.js';
import type { Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { DiffEditorWidget } from '../../../../editor/browser/widget/diffEditor/diffEditorWidget.js';
import { Selection } from '../../../../editor/common/core/selection.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { compareAttempts, type AttemptBlockReason, type AttemptComparison, type AttemptEvidence, type AttemptRange, type AttemptSide } from '../../../../platform/ai/common/attemptComparison.js';
import type { AttemptModelResult } from '../../../../platform/ai/common/attemptModels.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { StudioPagingCase } from './studioPagingCase.js';
import { startPagingRun } from './studioPagingRun.js';
import { StudioPagingRunDialog } from './studioPagingRunDialog.js';
import './media/studioComparison.css';

const $ = dom.$;
const sides = ['A', 'B'] as const;
const tabs = ['输入差异', '代码差异', '复验结果'] as const;
type Tab = typeof tabs[number];
type Pair<T> = Readonly<Record<AttemptSide, T>>;
export interface FileSnapshot { readonly path: string; readonly before: string; readonly after: Pair<string> }
interface Observation { readonly pair: Pair<AttemptEvidence>; readonly snapshots: readonly FileSnapshot[] }
interface FileSelections { readonly original?: readonly Selection[]; readonly modified?: readonly Selection[] }

/** Navigation only. Evidence and preview eligibility are always read afresh. */
export interface ComparisonViewState {
	readonly condition: number;
	readonly tab: Tab;
	readonly side: AttemptSide;
	readonly path: string;
	readonly selections: ReadonlyMap<string, FileSelections>;
}

/** Owned by the editor input. Only a running session can provide these
 * capabilities. Preview IDs are ephemeral and never part of view state. */
export interface ComparisonActions {
	compare(): Promise<AttemptComparison | undefined>;
	preview(side: AttemptSide): Promise<string | undefined>;
	adopt(id: string): Promise<'applied' | 'conflict' | 'incomplete' | 'blocked' | 'busy'>;
	undo(): Promise<'undone' | 'conflict' | 'incomplete' | 'busy' | 'blocked'>;
	readonly adoption?: { readonly side: AttemptSide; readonly status: 'applying' | 'applied' | 'incomplete' | 'undone' };
	readonly onDidChangeAdoption?: Event<void>;
	readonly onDidExpire?: Event<void>;
	readonly previewReview?: 'dirty' | 'changed';
	invalidate(): void;
	dispose(): void;
}

/** Only approved local text can enter a document. Paths and run IDs are
 * display keys, never a reason to load a file or execute a check. */
export interface ComparisonDocument {
	readonly live?: ComparisonActions;
	readonly reveal?: () => Promise<void>;
	readonly revealSide?: (side: AttemptSide) => Promise<void>;
	readonly hasDraft?: () => boolean;
	readonly measurements?: Pair<AttemptModelResult>;
	readonly caseFile?: 'paging';
	readonly title: string;
	readonly caption: string;
	readonly description: string;
	readonly question: string;
	readonly command: string;
	readonly cases: Readonly<Record<string, string>>;
	readonly output: Readonly<Record<string, string>>;
	readonly options: readonly string[];
	read(index: number): Observation;
}

const reasons: Record<AttemptBlockReason, string> = {
	baselineUnavailable: '起始代码无法核验', differentStart: '两次尝试的起始代码不同', sharedDirectory: '目录没有独立隔离',
	unfinished: '尝试尚未完成', targetUnavailable: '原文件或授权已变化', unverifiedInputs: '实际输入无法核验',
	differentModel: '使用了不同模型', differentParameters: '模型参数不同', differentPermissions: '权限范围不同', differentInputs: '其他输入也有变化',
	selectionCount: '需要只替换一处选区', invalidPath: '文件路径无法核验', invalidPatch: '代码差异无法核验',
	notRun: '复验未运行', incompleteCheck: '检查记录不完整', differentCommand: '检查命令不同', differentEnvironment: '复验环境不同',
	testsChanged: '测试已被修改', differentFailures: '原始失败用例不同', wrongRun: '运行记录与代码版本不符',
	editedAfterCheck: '复验后又有编辑', inconsistentResults: '同样的改动产生了不同结果',
};

function selection(text: string, range: AttemptRange): string | undefined {
	const lines = text.split(/\r?\n/).slice(range.startLine - 1, range.endLine);
	if (!lines.length || lines.length !== range.endLine - range.startLine + 1
		|| range.endColumn > lines[lines.length - 1].length + 1 || range.startColumn > lines[0].length + 1) { return undefined; }
	lines[lines.length - 1] = lines[lines.length - 1].slice(0, range.endColumn - 1);
	lines[0] = lines[0].slice(range.startColumn - 1);
	return lines.join('\n');
}

/** Compute the totals and excerpt together, once per checked snapshot.
 * Never count an abbreviated preview or a partial diff as the full change. */
function fileSummary(before: string, after: string) {
	if (before === after || before.length + after.length > 65536) { return undefined; }
	const lines = (text: string) => text ? text.replace(/(?:\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/) : [];
	const old = lines(before), current = lines(after);
	let budget = 128;
	const result = new LcsDiff({ getElements: () => old }, { getElements: () => current }, () => --budget > 0).ComputeDiff(false);
	if (result.quitEarly || !result.changes.length) { return undefined; }
	let added = 0, removed = 0;
	for (const change of result.changes) {
		added += change.modifiedLength;
		removed += change.originalLength;
	}
	return { added, removed, old, current, changes: result.changes };
}

type FileSummary = ReturnType<typeof fileSummary>;

function snippet(parent: HTMLElement, file: FileSnapshot, side: AttemptSide, summary: FileSummary): void {
	if (file.before === file.after[side]) { dom.append(parent, $('p', undefined, '这份方案未修改此文件。')); return; }
	if (!summary) { dom.append(parent, $('p', undefined, '请打开完整代码差异。')); return; }
	const { old, current, changes } = summary;
	const code = dom.append(parent, $('pre.compare-snippet', { 'aria-label': '变更片段', tabIndex: 0 }));
	let count = 0;
	for (const change of changes) {
		for (const [sign, changed] of [['−', old.slice(change.originalStart, change.originalStart + change.originalLength)],
			['+', current.slice(change.modifiedStart, change.modifiedStart + change.modifiedLength)]] as const) {
			for (const line of changed) {
				if (++count > 8) { dom.append(code, $('span', undefined, '…')); return; }
				dom.append(code, $(sign === '+' ? 'span.plus' : 'span.minus', undefined, sign + ' ' + line));
			}
		}
	}
}

export class StudioComparisonView extends Disposable {
	private readonly page = $('.compare-page');
	private readonly content = $('.compare-content');
	private readonly live = $('span.compare-live', { role: 'status', 'aria-live': 'polite' });
	private readonly tabs = new Map<Tab, HTMLButtonElement>();
	private readonly details = this._register(new DisposableStore());
	private readonly selections = new Map<string, FileSelections>();
	private condition = 0;
	private current!: Observation;
	private readonly summaries = new Map<string, Pair<FileSummary>>();
	private comparison!: AttemptComparison;
	private tab: Tab = '复验结果';
	private side: AttemptSide = 'B';
	private path = '';
	private preview = false;
	private readonly actions = $('.compare-actions');
	private readonly status = $('span.compare-status', { role: 'status', 'aria-live': 'polite' });
	private revision = 0;
	private ticket?: string;
	private pending?: 'checking' | 'preview' | 'adopt' | 'undo';
	private unavailable = false;
	private message = '';

	constructor(
		container: HTMLElement,
		private readonly document: ComparisonDocument,
		saved: ComparisonViewState | undefined,
		private readonly close: () => void,
		openResult: (document: ComparisonDocument) => Promise<void>,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IModelService private readonly models: IModelService,
	) {
		super();
		if (document.revealSide) { this.page.classList.add('compare-turn'); }
		dom.append(container, this.page);
		this._register(toDisposable(() => this.page.remove()));
		const top = dom.append(this.page, $('header.compare-top'));
		const exit = dom.append(top, $('button.compare-close', { type: 'button', title: '返回上一个编辑器', 'aria-label': '关闭方案对比' }));
		dom.append(exit, renderIcon(Codicon.arrowLeft));
		this._register(dom.addDisposableListener(exit, 'click', close));
		dom.append(top, $('span.compare-caption', { title: document.description }, document.caption));
		if (document.live) {
			const session = document.live;
			dom.append(top, this.actions);
			dom.append(this.actions, this.status);
			if (document.reveal) {
				const reveal = dom.append(this.actions, $('button.compare-reveal', { type: 'button' }, renderIcon(Codicon.folderOpened), '查看目录'));
				this._register(dom.addDisposableListener(reveal, 'click', () => {
					void document.reveal?.().catch(() => { this.status.textContent = '无法打开临时目录。'; });
				}));
			}
			if (session.onDidExpire) {
				this._register(session.onDidExpire(() => {
					if (document.revealSide) {
						this.revision++;
						this.details.clear();
						dom.clearNode(this.page);
						return;
					}
					if (this.pending === 'adopt' || this.pending === 'undo') { return; }
					this.revision++;
					this.pending = this.ticket = undefined;
					this.preview = false;
					this.unavailable = true;
					this.message = '目录或权限已变化。';
					this.render();
				}));
			}
			this._register(toDisposable(() => {
				this.revision++;
				this.ticket = undefined;
				session.invalidate();
			}));
			if (session.onDidChangeAdoption) {
				// A write can settle while this input is hidden and reopened.
				this._register(session.onDidChangeAdoption(() => {
					if (this.pending === 'adopt' || this.pending === 'undo') { return; }
					this.revision++;
					this.pending = this.ticket = undefined;
					this.preview = this.unavailable = false;
					this.message = '';
					if (session.adoption) { this.render(); } else { void this.refresh(); }
				}));
			}
		} else if (document.options.length) {
			const field = dom.append(top, $('label.compare-conditions', undefined, $('span', undefined, '示例条件')));
			const select = dom.append(field, $<HTMLSelectElement>('select', { 'aria-label': '示例条件' }));
			dom.append(field, renderIcon(Codicon.chevronDown));
			for (const option of document.options) { dom.append(select, $('option', undefined, option)); }
			select.selectedIndex = saved?.condition ?? 0;
			this._register(dom.addDisposableListener(select, 'change', () => this.load(select.selectedIndex)));
			if (document.caseFile === 'paging') {
				this._register(instantiation.createInstance(StudioPagingRunDialog, top, async (id, signal, approve, progress, onRetained) => {
					const result = await instantiation.invokeFunction(startPagingRun, id, signal, approve, progress, onRetained);
					try {
						signal.throwIfAborted();
						await openResult(result);
					} catch {
						result.live?.dispose();
						throw new Error('无法打开本次重跑结果。');
					}
				}));
				this._register(instantiation.createInstance(StudioPagingCase, top, () => {
					select.selectedIndex = 0;
					this.tab = '复验结果';
					this.load(0);
					this.live.textContent = '案例已核对，正在查看相同检查下的两份结果。';
					this.focus();
				}));
			}
		}
		const intro = dom.append(this.page, $('.compare-intro'));
		dom.append(intro, $('h1', undefined, document.title), $('p', undefined, document.question));
		const bar = dom.append(this.page, $('.compare-tabs', { role: 'tablist', 'aria-label': '对比内容' }));
		this.content.id = generateUuid();
		this.content.setAttribute('role', 'tabpanel');
		for (const tab of tabs) {
			const button = dom.append(bar, $<HTMLButtonElement>('button', { type: 'button', role: 'tab', 'aria-controls': this.content.id, id: generateUuid() }, tab));
			this.tabs.set(tab, button);
			this._register(dom.addDisposableListener(button, 'click', () => this.switchTab(tab)));
			this._register(dom.addDisposableListener(button, 'keydown', (event: KeyboardEvent) => {
				const index = tabs.indexOf(tab);
				const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
					: event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
				if (next < 0) { return; }
				dom.EventHelper.stop(event, true);
				this.switchTab(tabs[next]);
			}));
		}
		dom.append(this.page, this.live, this.content, $('footer.compare-footnote', undefined, document.description));
		this._register(dom.addDisposableListener(this.page, 'keydown', (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.defaultPrevented || (dom.isHTMLElement(event.target) && event.target.tagName === 'SELECT')) { return; }
			dom.EventHelper.stop(event, true);
			if (this.preview || this.pending === 'preview') { this.switchTab('复验结果'); } else { this.close(); }
		}));
		this.load(saved?.condition ?? 0, saved);
	}

	focus(): void { this.tabs.get(this.tab)?.focus({ preventScroll: true }); }

	getViewState(): ComparisonViewState {
		return { condition: this.condition, tab: this.tab, side: this.side, path: this.path, selections: new Map(this.selections) };
	}

	private load(index: number, saved?: ComparisonViewState): void {
		this.condition = index;
		this.current = this.document.read(index);
		this.summaries.clear();
		let budget = 512 * 1024;
		for (const { path, before, after } of this.current.snapshots) {
			budget -= 2 * before.length + after.A.length + after.B.length;
			if (budget < 0) { break; }
			this.summaries.set(path, { A: fileSummary(before, after.A), B: fileSummary(before, after.B) });
		}
		this.comparison = compareAttempts(this.current.pair.A, this.current.pair.B);
		this.preview = false;
		this.tab = saved?.tab ?? this.tab;
		this.side = saved?.side ?? this.comparison.winner ?? 'B';
		this.path = this.comparison.files.find(file => file.path === saved?.path)?.path
			?? this.comparison.files.find(file => this.current.pair.B.files.some(entry => entry.path === file.path && entry.testDefinition))?.path
			?? this.comparison.files[0]?.path ?? '';
		this.selections.clear();
		for (const file of this.comparison.files) {
			const selections = saved?.selections.get(file.path);
			if (selections) { this.selections.set(file.path, selections); }
		}
		if (this.document.live && !this.document.live.adoption) { void this.refresh(); }
		else { this.render(); }
	}

	private cancelPreview(): void {
		if (!this.document.live || !this.preview && this.pending !== 'preview') { return; }
		this.revision++;
		this.pending = this.ticket = undefined;
		this.preview = false;
		this.document.live.invalidate();
	}

	private switchTab(tab: Tab, preview = false): void {
		if (!preview) { this.cancelPreview(); }
		this.tab = tab;
		this.preview = preview && this.comparison.preview[this.side];
		this.render();
		this.page.parentElement?.scrollTo({ top: 0 });
		this.focus();
	}

	private button(parent: HTMLElement, cls: string, text: string, action: () => void): HTMLButtonElement {
		const button = dom.append(parent, $<HTMLButtonElement>('button.' + cls, { type: 'button' }, text));
		this.details.add(dom.addDisposableListener(button, 'click', action));
		return button;
	}

	private async refresh(message = ''): Promise<void> {
		const session = this.document.live;
		if (!session || this.pending || session.adoption) { return; }
		this.cancelPreview();
		const revision = ++this.revision;
		this.pending = 'checking';
		this.render();
		let result: AttemptComparison | undefined;
		try { result = await session.compare(); } catch { /* Keep the historical results, without eligibility. */ }
		if (revision !== this.revision) { return; }
		this.pending = undefined;
		this.unavailable = !result;
		if (result) { this.comparison = result; }
		this.message = message;
		this.render();
	}

	private async openPreview(): Promise<void> {
		const session = this.document.live;
		if (session) {
			if (this.pending || this.unavailable || session.adoption) { return; }
			const revision = ++this.revision;
			this.pending = 'preview';
			this.message = '';
			this.render();
			this.focus();
			let id: string | undefined;
			try { id = await session.preview(this.side); } catch { /* Require fresh checks. */ }
			if (revision !== this.revision) { return; }
			this.pending = undefined;
			if (!id) {
				session.invalidate();
				return this.refresh('预览未完成，尚未采纳。');
			}
			this.ticket = id;
		}
		this.switchTab('代码差异', true);
	}

	private async write(action: 'adopt' | 'undo'): Promise<void> {
		const session = this.document.live;
		const ticket = this.ticket;
		if (!session || this.pending || (action === 'adopt' ? !ticket || !this.preview || session.adoption : session.adoption?.status !== 'applied')) { return; }
		// Drop the button and the ticket together, even when the host is busy.
		const revision = ++this.revision;
		this.pending = action;
		this.ticket = undefined;
		this.preview = false;
		this.message = '';
		this.switchTab('复验结果');
		let result;
		try { result = action === 'adopt' ? await session.adopt(ticket!) : await session.undo(); }
		catch { result = 'incomplete' as const; }
		if (revision !== this.revision) { return; }
		this.pending = undefined;
		if (result === 'incomplete') {
			this.message = '写入结果未确认，请检查原文件。';
			this.unavailable = true;
		} else if (result !== 'applied' && result !== 'undone') {
			const reason = result === 'busy' ? '有任务正在进行' : result === 'conflict' ? '文件或权限已变化' : '操作已失效';
			if (action === 'adopt') { return this.refresh(reason + '，未采纳。'); }
			this.message = reason + '，未撤销。';
		}
		this.render();
	}

	private renderActions(session: ComparisonActions): void {
		const adoption = session.adoption;
		const reveal = this.document.revealSide;
		if (reveal) {
			const side = this.side;
			const button = this.button(this.actions, 'compare-reveal', '查看 ' + side + ' 目录', () => {
				void reveal(side).catch(() => { this.status.textContent = '无法打开工作树。'; });
			});
			button.prepend(renderIcon(Codicon.folderOpened));
			this.details.add(toDisposable(() => button.remove()));
		}
		if (this.pending) {
			this.status.textContent = { checking: '正在核对两份方案…', preview: '正在核对方案 ' + this.side + '…', adopt: '正在采纳…', undo: '正在撤销…' }[this.pending];
			return;
		}
		let button: HTMLButtonElement;
		if (adoption) {
			const label = { applying: '正在采纳', applied: '已采纳', undone: '已撤销', incomplete: '' }[adoption.status];
			this.status.textContent = this.message || (label ? label + '方案 ' + adoption.side
				+ (adoption.status === 'applied' && this.document.hasDraft?.() ? ' · 仅更新编辑器，尚未保存' : '') : '写入结果未确认，请检查原文件。');
			if (adoption.status !== 'applied' || this.unavailable) { return; }
			button = this.button(this.actions, 'compare-undo', '撤销采纳', () => void this.write('undo'));
			button.prepend(renderIcon(Codicon.discard));
		} else {
			this.status.textContent = this.message;
			button = this.button(this.actions, 'compare-refresh', '重新核对', () => {
				this.focus();
				void this.refresh();
			});
			button.prepend(renderIcon(Codicon.refresh));
		}
		this.details.add(toDisposable(() => button.remove()));
	}

	private render(): void {
		this.details.clear();
		if (this.document.live) { this.renderActions(this.document.live); }
		this.activePath = undefined;
		this.activeSide = undefined;
		dom.clearNode(this.content);
		this.content.dataset.tab = this.tab;
		this.content.dataset.preview = String(this.preview);
		for (const [tab, button] of this.tabs) {
			button.setAttribute('aria-selected', String(tab === this.tab));
			button.tabIndex = tab === this.tab ? 0 : -1;
		}
		this.content.setAttribute('aria-labelledby', this.tabs.get(this.tab)!.id);
		if (this.pending === 'checking') {
			this.live.textContent = '';
			return;
		}
		const { winner, blocks } = this.comparison;
		const unverified = this.unavailable || blocks.length > 0;
		const headline = unverified ? '暂时无法比较' : winner ? '方案 ' + winner + ' 通过全部检查' : '两份方案已复验';
		this.live.textContent = headline + (this.unavailable ? '，核对未完成' : unverified ? '，' + reasons[blocks[0].reason] : '');
		const main = dom.append(this.content, $('.compare-main'));
		if (unverified) {
			const issue = dom.append(main, $('.compare-warning'));
			dom.append(issue, renderIcon(Codicon.warning));
			const text = dom.append(issue, $('div'));
			dom.append(text, $('strong', undefined, headline));
			const details = [...new Set(blocks.map(({ side, reason }) => (side === 'both' || blocks.some(other => other.reason === reason && other.side !== side)
				? '' : '方案 ' + side + ' · ') + reasons[reason]))];
			dom.append(text, $('p', undefined, (this.unavailable ? '核对未完成，仅显示历史记录' : details.join('。')) + '。已停用方案预览。'));
		}
		if (this.tab === '输入差异') { this.inputPanel(main); }
		else if (this.tab === '代码差异') { this.codePanel(main); }
		else { this.checkPanel(main, headline); }
		this.filesPanel(dom.append(this.content, $('aside.compare-files', { 'aria-label': '方案文件' })));
	}

	private modelResults(main: HTMLElement, expanded: boolean): void {
		const pair = this.document.measurements;
		if (!pair) { return; }
		const table = dom.append(main, $('table.compare-models', { 'aria-label': '模型请求与用量' }));
		const heading = dom.append(dom.append(table, $('thead')), $('tr'));
		for (const text of ['请求', '方案 A', '方案 B']) { dom.append(heading, $('th', { scope: 'col' }, text)); }
		const body = dom.append(table, $('tbody'));
		const row = (label: string, value: (result: AttemptModelResult) => string) => {
			const tr = dom.append(body, $('tr', undefined, $('th', { scope: 'row' }, label)));
			for (const side of sides) { dom.append(tr, $('td', undefined, $('bdi', undefined, value(pair[side])))); }
		};
		row('模型', result => result.modelId);
		row('回复', result => ({ completed: '已收到', failed: '失败', cancelled: '已取消' })[result.state]);
		row('请求用时', result => result.elapsedMs + ' ms');
		row('输入 / 输出', result => result.usage ? result.usage.inputTokens + ' / ' + result.usage.outputTokens + ' Token' : '未知');
		row('报告费用', result => result.usage?.charge ? result.usage.charge.currency + ' ' + result.usage.charge.amount : '未知');
		if (expanded) {
			row('连接', result => result.name);
			row('协议', result => result.apiType === 'anthropic' ? 'Anthropic' : 'OpenAI');
			row('上下文窗口', result => result.contextWindowTokens ? result.contextWindowTokens + ' Token' : '未知');
			row('工具', () => '未启用');
			row('选区', result => result.submitted ? result.selectedBytes + ' 字节' : '发送未确认');
		}
	}

	private inputPanel(main: HTMLElement): void {
		const pair = this.document.measurements;
		dom.append(main, $('h2', undefined, pair ? '固定选区与模型差异' : '选区变化'));
		if (pair) {
			this.modelResults(main, true);
			const { A, B } = pair;
			dom.append(main, $('p', undefined, A.submitted && B.submitted
				? '两次提交均核对了相同的系统提示、原提问、替换要求、相对路径和选区。输出上限为 2,048 Token。'
				: '有请求未能确认发送。下方仅展示准备提交的选区。'));
		}
		const same = !this.comparison.blocks.some(block => ['differentInputs', 'differentModel', 'differentParameters', 'differentPermissions', 'unverifiedInputs', 'selectionCount'].includes(block.reason));
		if (same && !pair) { dom.append(main, $('p', undefined, '只替换了一处选区。模型、参数、权限及其余输入相同。')); }
		for (const input of this.comparison.inputs) {
			for (const side of sides) {
				if (pair && side === 'B') { continue; }
				const range = input[side];
				const block = dom.append(main, $('section.compare-selection'));
				const meta = dom.append(block, $('h3', undefined, pair ? '共同选区' : '方案 ' + side));
				if (!range) { dom.append(block, $('p', undefined, '未记录选区。')); continue; }
				const file = this.current.snapshots.find(entry => entry.path === range.path);
				const value = file && selection(file.before, range);
				const lines = range.startLine === range.endLine ? range.startLine : range.startLine + '–' + range.endLine;
				dom.append(meta, $('span', undefined, range.path + ' · 第 ' + lines + ' 行'));
				if (value !== undefined) { dom.append(block, $('pre', { tabIndex: 0 }, value)); }
				else { dom.append(block, $('p', undefined, '选区正文不可用。')); }
			}
		}
	}

	private checkPanel(main: HTMLElement, headline: string): void {
		const { checks, winner, comparable } = this.comparison;
		if (comparable && !this.unavailable) {
			const outcome = dom.append(main, $('h2.compare-verdict'));
			dom.append(outcome, renderIcon(winner ? Codicon.pass : Codicon.info), $('span', undefined, headline));
		}
		const items = [...new Set(sides.flatMap(side => [...checks[side].originalFailures, ...checks[side].newFailures]))];
		const table = dom.append(main, $('table.compare-checks', { 'aria-label': '原始失败与复验状态' }));
		const header = dom.append(dom.append(table, $('thead')), $('tr'));
		for (const name of ['失败用例', '方案 A', '方案 B']) { dom.append(header, $('th', { scope: 'col' }, name)); }
		const body = dom.append(table, $('tbody'));
		this.modelResults(main, false);
		const output = dom.append(main, $('.compare-output'));
		const logs = new Map<AttemptSide, HTMLDetailsElement>();
		for (const id of items) {
			const row = dom.append(body, $('tr'));
			dom.append(row, $('th', { scope: 'row' }, this.document.cases[id] ?? id));
			for (const side of sides) {
				const result = checks[side];
				const state = result.verification.status === 'notRun' ? '未运行' : result.fixed.includes(id) ? '已修复'
					: result.remaining.includes(id) ? '仍失败' : result.newFailures.includes(id) ? '新增失败' : '未核实';
				const cell = dom.append(row, $('td'));
				const button = this.button(cell, 'compare-result', state, () => {
					const details = logs.get(side);
					if (details) {
						details.open = true;
						details.focus();
						details.scrollIntoView({ block: 'nearest' });
					}
				});
				button.dataset.state = state;
				button.title = '查看方案 ' + side + ' 的检查记录';
				button.prepend(renderIcon(state === '已修复' ? Codicon.pass : state.includes('失败') ? Codicon.error : Codicon.circleSlash));
			}
		}
		if (!items.length) { dom.append(main, $('p', undefined, '没有可核对的失败用例。')); }
		dom.append(output, $('h3', undefined, '检查记录'), $('code', undefined, this.document.command));
		for (const side of sides) {
			const result = checks[side];
			const details = dom.append(output, $<HTMLDetailsElement>('details', { tabIndex: -1 }));
			logs.set(side, details);
			const summary = dom.append(details, $('summary'));
			const count = result.remaining.length + result.newFailures.length;
			const status = result.verification.status === 'notRun' ? '未运行' : result.unverified.length ? result.unverified.length + ' 项未核实'
				: count ? count + ' 项失败' : '无剩余失败';
			dom.append(summary, $('span', undefined, '方案 ' + side + ' · ' + status), renderIcon(Codicon.chevronDown));
			for (const [title, check] of [['首次检查', result.original], ['复验', result.verification]] as const) {
				if (check.status === 'notRun') {
					const why = { sandbox: '沙箱不可用', cancelled: '已取消', denied: '未获允许', unavailable: '环境不可用', other: '原因未记录' };
					dom.append(details, $('p', undefined, title + '未运行 · ' + why[check.reason]));
					continue;
				}
				dom.append(details, $('p', undefined, title + ' · ' + (check.runId ?? '未知运行') + ' · 退出码 ' + (check.exitCode ?? '未知')));
				const excerpt = check.runId && Object.hasOwn(this.document.output, check.runId) ? this.document.output[check.runId] : undefined;
				dom.append(details, $('pre', { tabIndex: 0 }, excerpt ?? '原始输出不可用。'));
			}
		}
	}

	private filesPanel(aside: HTMLElement): void {
		const heading = dom.append(aside, $('.compare-files-heading'));
		dom.append(heading, $('h3', undefined, this.preview ? '已选方案 ' + this.side : '文件变更'));
		if (!this.preview) {
			const picker = dom.append(heading, $('.compare-sides', { role: 'group', 'aria-label': '查看方案' }));
			for (const side of sides) {
				const button = this.button(picker, 'compare-side', side, () => {
					if (this.side === side) { return; }
					this.cancelPreview();
					this.side = side;
					this.render();
					this.activeSide?.focus({ preventScroll: true });
				});
				button.setAttribute('aria-label', '查看方案 ' + side);
				button.setAttribute('aria-pressed', String(side === this.side));
				if (side === this.side) { this.activeSide = button; }
			}
		}
		const files = dom.append(aside, $('.compare-paths'));
		const current = this.comparison.files.filter(file => !this.preview || file[this.side]);
		for (const file of current) {
			const entry = this.button(files, 'compare-path', '', () => {
				if (this.pending === 'preview') { this.cancelPreview(); }
				this.path = file.path;
				this.render();
				this.activePath?.focus({ preventScroll: true });
			});
			const split = file.path.lastIndexOf('/') + 1;
			dom.append(entry, renderIcon(Codicon.fileCode), $('bdi.compare-path-name', undefined,
				$('span', undefined, file.path.slice(0, split)), $('strong', undefined, file.path.slice(split))));
			const summary = this.summaries.get(file.path)?.[this.side];
			if (summary) {
				const { added, removed } = summary;
				const counts = dom.append(entry, $('span.compare-counts', { 'aria-hidden': 'true' }));
				if (added) { dom.append(counts, $('span.plus', undefined, '+' + added)); }
				if (removed) { dom.append(counts, $('span.minus', undefined, '−' + removed)); }
				entry.setAttribute('aria-label', file.path + '，增加 ' + added + ' 行，删除 ' + removed + ' 行');
			}
			entry.title = file.path;
			entry.setAttribute('aria-pressed', String(file.path === this.path));
			if (file.path === this.path) { this.activePath = entry; }
		}
		const selected = this.current.snapshots.find(entry => entry.path === this.path);
		if (this.tab !== '代码差异' && selected) {
			snippet(aside, selected, this.side, this.summaries.get(selected.path)?.[this.side]);
			this.button(aside, 'compare-open-code', '查看代码差异', () => this.switchTab('代码差异')).append(renderIcon(Codicon.arrowRight));
		}
		if (this.document.live?.adoption || this.unavailable) { return; }
		if (this.pending === 'preview') {
			this.button(aside, 'compare-back', '取消预览', () => this.switchTab('复验结果'));
		} else if (this.pending) {
			return;
		} else if (this.preview) {
			this.button(aside, 'compare-back', '返回对比', () => this.switchTab('复验结果'));
			if (this.ticket) {
				this.button(aside, 'compare-adopt', '采纳方案 ' + this.side, () => void this.write('adopt'));
			}
		} else if (this.comparison.preview[this.side] && selected && current.some(file => file[this.side])) {
			if (this.document.live && current.some(file => file[this.side] && !this.current.snapshots.some(snapshot => snapshot.path === file.path))) {
				dom.append(aside, $('p.compare-disabled', undefined, '部分文件缺少预览，暂不能采纳。'));
				return;
			}
			this.button(aside, 'compare-preview', '预览方案 ' + this.side, () => {
				if (!current.find(file => file.path === this.path)?.[this.side]) {
					this.path = current.find(file => file[this.side])!.path;
				}
				void this.openPreview();
			});
		} else if (this.comparison.comparable) {
			dom.append(aside, $('p.compare-disabled', undefined, '此方案仍有失败项，暂不能采纳。'));
		}
	}

	private activePath?: HTMLButtonElement;
	private activeSide?: HTMLButtonElement;

	private codePanel(main: HTMLElement): void {
		const file = this.current.snapshots.find(entry => entry.path === this.path);
		const meta = dom.append(main, $('h2.compare-code-title', undefined, this.preview ? '预览方案 ' + this.side : '方案 ' + this.side + ' 的修改'));
		if (!file) { dom.append(main, $('p', undefined, '无法读取这份差异。')); return; }
		if (this.preview) {
			const count = this.comparison.files.filter(change => change[this.side]).length;
			const target = this.document.reveal ? '仅更新临时副本 source 中的 ' : '采纳后将更新原目录中的 ';
			const review = this.document.live?.previewReview;
			const hint = review ? (review === 'dirty' ? '有未保存修改' : '原文件已变化') + ' · 采纳前需重新审查差异' : target + count + ' 个文件';
			dom.append(meta, $('span', undefined, this.ticket ? hint : '只读 · 不写入项目'));
		}
		const host = dom.append(main, $('.compare-editor'));
		const options = { isSimpleWidget: true, contributions: [] };
		// The snapshot URIs never point to project files. Dispose the widget
		// before its two private models when switching file, side or tab.
		const diff = this.details.add(this.instantiation.createInstance(DiffEditorWidget, host, {
			readOnly: true, domReadOnly: true, originalEditable: false, tabFocusMode: true,
			originalAriaLabel: '起始代码', modifiedAriaLabel: '方案 ' + this.side + ' 的代码',
			isInEmbeddedEditor: true, renderSideBySide: true, useInlineViewWhenSpaceIsLimited: true,
			renderSideBySideInlineBreakpoint: 800, enableSplitViewResizing: false, ignoreTrimWhitespace: false,
			renderMarginRevertIcon: false, renderGutterMenu: false, diffCodeLens: false,
			links: false, contextmenu: false, folding: false, minimap: { enabled: false }, stickyScroll: { enabled: false },
			diffWordWrap: 'on', scrollBeyondLastLine: false, renderOverviewRuler: false,
			padding: { top: 12, bottom: 12 }, lineNumbersMinChars: 2, automaticLayout: true,
		}, { originalEditor: options, modifiedEditor: options }));
		const original = this.details.add(this.models.createModel(file.before, null, undefined, true));
		const modified = this.details.add(this.models.createModel(file.after[this.side], null, undefined, true));
		diff.setModel({ original, modified });
		for (const [key, editor, model] of [['original', diff.getOriginalEditor(), original], ['modified', diff.getModifiedEditor(), modified]] as const) {
			const saved = this.selections.get(file.path)?.[key];
			if (saved?.length) {
				const ranges = saved.map(range => Selection.fromRange(model.validateRange(range), range.getDirection()));
				editor.setSelections(ranges);
				editor.revealPositionInCenterIfOutsideViewport(ranges[0].getPosition());
			}
			// Listen after restoring so a shorter variant cannot overwrite the original coordinates.
			this.details.add(editor.onDidChangeCursorSelection(({ selection, secondarySelections }) => {
				this.selections.set(file.path, { ...this.selections.get(file.path), [key]: [selection, ...secondarySelections] });
			}));
		}
	}
}
