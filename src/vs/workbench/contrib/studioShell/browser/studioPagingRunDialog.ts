/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { isLinux, isMacintosh } from '../../../../base/common/platform.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IAIModelService } from '../../../../platform/ai/browser/aiModelService.js';
import { pagingRunCommand, turnCheckCommand } from '../../../../platform/ai/browser/pagingCheck.js';
import type { AttemptRange } from '../../../../platform/ai/common/attemptComparison.js';
import { attemptChoices, bindAttemptModels, type AttemptModelPair } from '../../../../platform/ai/common/attemptModels.js';
import { nativeFilePlatform } from '../../../../platform/ai/common/nativeFileRequest.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ILanguageModelsConfigurationService } from '../../chat/common/languageModelsConfiguration.js';
import './media/studioPagingRun.css';

const $ = dom.$;
export type PagingApproval =
	| { side: 'A' | 'B'; kind: 'send'; question: string; range: AttemptRange; selection: string; system: string; instruction: string }
	| { side: 'A' | 'B'; kind: 'check'; text: string };
export type ApprovePagingStep = (request: PagingApproval, active: AbortSignal) => Promise<boolean>;
export type PagingProgress = (status: string, stopRequest?: () => void) => void;
type Start = (id: string, signal: AbortSignal, approve: ApprovePagingStep,
	progress: PagingProgress, onRetained: (reveal: () => Promise<void>) => void, pair?: AttemptModelPair) => Promise<void>;

/** Opening the offline example does not select a model, create a directory or grant any operation. */
export class StudioPagingRunDialog extends Disposable {
	constructor(
		parent: HTMLElement,
		input: Start | { run: Start; trigger: HTMLButtonElement; modelsOnly: boolean; leave(): void },
		@IAIModelService models: IAIModelService,
		@ICommandService commands: ICommandService,
		@IConfigurationService configuration: IConfigurationService,
		@ILanguageModelsConfigurationService groups: ILanguageModelsConfigurationService,
	) {
		super();
		const turn = typeof input === 'function' ? undefined : input;
		const start = typeof input === 'function' ? input : input.run;
		const heading = turn ? '比较两个选区' : '重跑分页案例';
		if (turn ? !nativeFilePlatform : !isMacintosh && !isLinux) {
			turn?.trigger.remove();
			return;
		}
		const trigger = turn?.trigger ?? dom.append(parent, $<HTMLButtonElement>('button.compare-rerun', { type: 'button', 'aria-haspopup': 'dialog' },
			renderIcon(Codicon.play), '用我的模型重跑…'));
		const retained = $('.paging-retained');
		(turn?.trigger ?? parent).after(retained);
		this._register(toDisposable(() => retained.remove()));
		const onRetained = (reveal: () => Promise<void>) => {
			if (!retained.parentElement) { return; }
			const row = dom.append(retained, $('.paging-notice'));
			const message = dom.append(row, $('span', { role: 'status' }, turn ? '已停止，工作树保留在项目旁。' : '重跑已停止。已写入的方案保留在系统临时目录中。'));
			const view = dom.append(row, $('button', { type: 'button' }, renderIcon(Codicon.folderOpened), '查看目录'));
			const dismiss = dom.append(row, $('button', { type: 'button', 'aria-label': '关闭提示，保留临时目录' }, renderIcon(Codicon.close)));
			const listeners = this._register(new DisposableStore());
			listeners.add(dom.addDisposableListener(view, 'click', () => {
				void reveal().catch(() => { message.textContent = '无法打开临时目录，请检查文件是否仍在。'; });
			}));
			listeners.add(dom.addDisposableListener(dismiss, 'click', () => {
				listeners.dispose();
				row.remove();
				trigger.focus();
			}));
		};
		const title = $('h2', { id: generateUuid() });
		const dialog = dom.append(parent, $<HTMLDialogElement>('dialog.paging-run', { 'aria-labelledby': title.id }));
		const close = $<HTMLButtonElement>('button.paging-close', { type: 'button', 'aria-label': '关闭重跑窗口' }, renderIcon(Codicon.close));
		dom.append(dialog, $('.paging-header', undefined, title, close));
		const content = dom.append(dialog, $('.paging-content'));
		const unavailable = dom.append(content, $('section.paging-unavailable', undefined,
			$('p', undefined, turn ? '对比选区需要 OpenAI 兼容模型。对比模型需要两个已保存的可用模型，支持 OpenAI 和 Anthropic 协议。'
				: '重跑需要已配置的 OpenAI 兼容模型。选择模型后，返回这里再开始。'),
			$('p', undefined, turn ? '核对原提问和两个选区无需连接模型。' : '离线查看和导出案例无需连接模型。')));
		const setup = dom.append(content, $('section.paging-setup'));
		const select = $<HTMLSelectElement>('select.paging-mode', { 'aria-label': '选择比较方式和方案 B 的模型' });
		const mode = dom.append(setup, $('label.paging-mode-label', undefined, '比较方式', select));
		const description = dom.append(setup, $('p'));
		const options = dom.append(setup, $('.paging-options'));
		const model = $<HTMLInputElement>('input.paging-model', { type: 'checkbox' });
		const modelName = $('strong');
		const identifier = $('bdi');
		dom.append(options, $('label', undefined, model, $('span', undefined, modelName, identifier)));
		const directory = $<HTMLInputElement>('input.paging-directory', { type: 'checkbox' });
		const folder = $('code');
		dom.append(options, $('label', undefined, directory, $('span', undefined, $('strong', undefined, turn ? '允许读取文件并新建两个 Git 工作树' : '新建系统临时目录'), folder)));
		dom.append(setup, $('p', undefined, turn
			? '在同一起点分别运行项目测试。每次发送、写入和检查前都需确认。保留有改动的工作树，采纳前不改原文件。'
			: '原始代码、A 和 B 各用一份独立副本。保留有改动的目录，当前项目不受影响。'));
		const approval = dom.append(content, $('section.paging-approval'));
		const instruction = dom.append(approval, $('p', { id: generateUuid() }));
		const question = dom.append(approval, $('p.paging-question', { id: generateUuid() }));
		const file = dom.append(approval, $('.paging-file', { id: generateUuid() }));
		const preview = dom.append(approval, $('pre.paging-preview', { tabindex: 0, 'aria-describedby': [instruction.id, question.id, file.id].join(' ') }));
		const system = $('pre.paging-system', { tabindex: 0, 'aria-label': '系统提示' });
		const full = $('pre.paging-full', { tabindex: 0, 'aria-label': '用户消息' });
		const messages = dom.append(approval, $<HTMLDetailsElement>('details.paging-messages', undefined,
			$('summary', undefined, renderIcon(Codicon.chevronRight), '查看完整消息'), $('h3', undefined, '用户消息'), full, $('h3', undefined, '系统提示'), system));
		const command = dom.append(content, $('.paging-command', undefined, $('span', undefined, '只读、断网沙箱'), $('code', undefined, turn ? turnCheckCommand : pagingRunCommand)));
		const status = dom.append(content, $('p.paging-status', { role: 'status', tabindex: -1 }));
		const actions = dom.append(dialog, $('.paging-actions'));
		const skip = dom.append(actions, $<HTMLButtonElement>('button.paging-skip', { type: 'button' }, '取消当前请求'));
		const cancel = dom.append(actions, $<HTMLButtonElement>('button.paging-cancel', { type: 'button' }));
		const manage = dom.append(actions, $<HTMLButtonElement>('button.paging-manage', { type: 'button' }, '管理模型'));
		const begin = dom.append(actions, $<HTMLButtonElement>('button.paging-start', { type: 'button' }, '创建目录并继续'));
		const allow = dom.append(actions, $<HTMLButtonElement>('button.paging-allow', { type: 'button' }));

		const subscription = this._register(new MutableDisposable());
		let id: string;
		let connection: object | undefined;
		let modelId: string;
		let running: AbortController | undefined;
		let pending: ((approved: boolean) => void) | undefined;
		const catalog = () => groups.getLanguageModelsProviderGroups();
		let choices: ReturnType<typeof attemptChoices>;
		let skipRequest: (() => void) | undefined;
		const alternate = () => choices?.alternatives[select.selectedIndex - (turn?.modelsOnly || models.currentProviderId !== 'openai' ? 0 : 1)];
		const eligible = () => models.connectionState === 'configured' && !!models.connection && !!models.currentModelId
			&& (models.currentProviderId === 'openai' && !turn?.modelsOnly || !!alternate());
		const current = () => eligible() && connection === models.connection && modelId === models.currentModelId;
		const update = () => { begin.disabled = !model.checked || !directory.checked || !current(); };
		const renderMode = () => {
			const peer = alternate();
			title.textContent = peer ? '对比两个模型' : heading;
			model.checked = directory.checked = false;
			modelName.textContent = peer ? 'A · ' + models.currentModelName + '　  B · ' + peer.name : '使用 ' + models.currentModelName;
			identifier.textContent = peer ? modelId + ' / ' + peer.modelId : '模型 ID · ' + modelId;
			description.textContent = peer
				? '固定当前选区，先请求 A，再请求 B。发送相同的原提问、指令、相对路径和选区。可能产生费用，不启用工具，不更改默认模型。'
				: turn ? '先用原选区 A，再用当前选区 B。两次新请求都将发送系统提示、原提问、替换要求、相对路径和对应选区，可能产生费用。不会重放历史和工具。'
					: '先运行 A，再运行 B。模型会收到固定系统提示、案例问题和选区，可能产生费用。每次发送和检查新代码前都要确认。';
			update();
		};
		const prepare = (error = '') => {
			id = generateUuid();
			connection = models.connection;
			modelId = models.currentModelId;
			skip.hidden = true;
			skipRequest = undefined;
			dom.clearNode(select);
			choices = turn ? attemptChoices(configuration, catalog()) : undefined;
			if (turn && !turn.modelsOnly && models.currentProviderId === 'openai') {
				dom.append(select, $('option', undefined, '固定模型，比较两个选区'));
			}
			for (const peer of choices?.alternatives ?? []) {
				dom.append(select, $('option', undefined, '固定当前选区，B 用 ' + peer.name + ' · ' + peer.modelId));
			}
			mode.hidden = !choices;
			const ready = eligible();
			if (ready) { renderMode(); } else { title.textContent = turn ? '先配置比较模型' : '先选择一个模型'; }
			unavailable.hidden = manage.hidden = ready;
			setup.hidden = command.hidden = begin.hidden = !ready;
			approval.hidden = allow.hidden = true;
			cancel.textContent = ready ? '取消' : '继续离线查看';
			model.checked = directory.checked = false;
			model.disabled = directory.disabled = !ready;
			if (!ready) { modelName.textContent = identifier.textContent = description.textContent = ''; }
			folder.textContent = turn ? '当前项目同级目录 · A 和 B' : 'ai-studio-paging-' + id;
			status.textContent = error;
			update();
			content.scrollTop = 0;
		};
		const dismiss = (restoreFocus: boolean) => {
			subscription.clear();
			dialog.close();
			if (restoreFocus) { trigger.focus(); }
		};
		const finishApproval = (accepted: boolean) => {
			const resolve = pending;
			pending = undefined;
			preview.textContent = question.textContent = file.textContent = full.textContent = system.textContent = '';
			messages.open = false;
			approval.hidden = allow.hidden = command.hidden = true;
			cancel.textContent = '停止';
			resolve?.(accepted);
		};
		const stop = (reason: 'cancel' | 'changed') => {
			if (!running) { dismiss(true); return; }
			if (running.signal.aborted) { return; }
			running.abort(reason);
			finishApproval(false);
			status.textContent = '正在停止…';
			status.focus();
		};
		const changed = '模型或连接已变化，请重新选择。';
		this._register(dom.addDisposableListener(trigger, 'click', () => {
			if (running || dialog.open) { return; }
			prepare();
			subscription.value = models.onDidChangeConnectionState(() => {
				if (current()) { return; }
				if (running) { stop('changed'); } else { prepare(changed); }
			});
			dialog.showModal();
			(model.disabled ? manage : model).focus();
		}));
		this._register(dom.addDisposableListener(manage, 'click', async () => {
			if (running || !dialog.open || manage.hidden) { return; }
			dismiss(true);
			turn?.leave();
			try {
				await commands.executeCommand('chat.modelConfiguration.open');
			} catch {
				if (!trigger.isConnected || dialog.open) { return; }
				trigger.click();
				status.textContent = '无法打开模型配置，请从设置中选择「管理模型」。';
				status.focus();
			}
		}));
		this._register(dom.addDisposableListener(select, 'change', renderMode));
		if (turn) {
			this._register(groups.onDidChangeLanguageModelGroups(() => {
				if (!dialog.open) { return; }
				if (running) { stop('changed'); } else { prepare(changed); }
			}));
		}
		this._register(dom.addDisposableListener(skip, 'click', () => {
			if (!running || !skipRequest || pending) { return; }
			skipRequest();
			skipRequest = undefined;
			skip.hidden = true;
			status.textContent = '正在取消当前请求…';
			cancel.focus();
		}));
		for (const input of [model, directory]) { this._register(dom.addDisposableListener(input, 'change', update)); }
		for (const button of [cancel, close]) { this._register(dom.addDisposableListener(button, 'click', () => stop('cancel'))); }
		this._register(dom.addDisposableListener(dialog, 'cancel', event => { event.preventDefault(); stop('cancel'); }));
		this._register(dom.addDisposableListener(dialog, 'keydown', (event: KeyboardEvent) => {
			event.stopPropagation();
			if (event.key === 'Escape') { event.preventDefault(); stop('cancel'); }
		}));
		this._register(dom.addDisposableListener(allow, 'click', (event: MouseEvent) => {
			if (!running || !pending || event.detail > 1) { return; }
			if (!current()) { stop('changed'); return; }
			finishApproval(true);
			status.textContent = '正在继续…';
			cancel.focus();
		}));
		this._register(dom.addDisposableListener(begin, 'click', async () => {
			if (!dialog.open || running || !model.checked || !directory.checked) { return; }
			if (!current()) { prepare(changed); return; }
			const controller = new AbortController();
			const peer = alternate();
			const pair = choices && peer && bindAttemptModels(configuration, catalog, choices.primary, peer, controller.signal);
			if (peer && !pair) { prepare(changed); return; }
			running = controller;
			const active = () => running === controller && dialog.open && !controller.signal.aborted;
			const progress: PagingProgress = (message, stopRequest) => {
				if (!active() || pending) { return; }
				skipRequest = stopRequest;
				skip.hidden = !stopRequest;
				cancel.textContent = pair ? '停止全部' : '停止';
				title.textContent = pair ? '对比两个模型' : heading;
				status.textContent = message;
			};
			const approve: ApprovePagingStep = async (request, step) => {
				const { side, kind } = request;
				if (step.aborted || !active() || pending) { return false; }
				if (!current()) { stop('changed'); return false; }
				skip.hidden = true;
				const send = kind === 'send';
				const target = pair?.[side].choice;
				const modelLabel = target ? target.name + ' · ' + target.modelId + '（' + (target.apiType === 'anthropic' ? 'Anthropic' : 'OpenAI') + ' · ' + target.origin + '）' : modelId;
				approval.dataset.side = side;
				approval.dataset.kind = kind;
				title.textContent = '方案 ' + side + (send ? ' · 发送前确认' : ' · 检查前确认');
				instruction.textContent = send ? (turn ? '在工作树中运行项目测试，复现失败后将以下内容发送到 ' : '起始代码检查完成后，将以下内容发送到 ') + modelLabel + '。'
					: '确认后，将以下代码写入方案 ' + side + ' 的临时副本，并在只读沙箱中复验。';
				question.hidden = file.hidden = messages.hidden = !send;
				if (request.kind === 'send') {
					const { path, startLine, endLine } = request.range;
					question.textContent = request.question;
					file.textContent = path + ' · 第 ' + (startLine === endLine ? startLine : startLine + '–' + endLine) + ' 行';
					full.textContent = request.instruction;
					system.textContent = request.system;
				}
				preview.setAttribute('aria-label', send ? '将发送的选区' : '修改后的完整文件');
				preview.textContent = request.kind === 'send' ? request.selection : request.text;
				status.textContent = '';
				cancel.textContent = '拒绝并停止';
				allow.textContent = send ? '检查并发送' : '写入并复验';
				approval.hidden = allow.hidden = command.hidden = false;
				preview.scrollTop = preview.scrollLeft = content.scrollTop = 0;
				preview.focus({ preventScroll: true });
				// Revocation must dismiss the pending approval even without another click.
				const expire = () => finishApproval(false);
				step.addEventListener('abort', expire, { once: true });
				try { return await new Promise<boolean>(resolve => { pending = resolve; }); }
				finally { step.removeEventListener('abort', expire); }
			};
			setup.hidden = begin.hidden = command.hidden = true;
			cancel.textContent = '停止';
			cancel.focus();
			progress(turn ? '正在核对起点并建立工作树…' : '正在创建临时目录…');
			let error = '';
			try { await start(id, controller.signal, approve, progress, onRetained, pair); }
			catch (e) { error = e instanceof Error && e.message || '未能完成重跑，请稍后再试。'; }
			finally {
				running = undefined;
				skipRequest = undefined;
				skip.hidden = true;
				finishApproval(false);
			}
			if (!dialog.open) { return; }
			if (controller.signal.reason === 'changed') { error = changed; }
			else if (controller.signal.aborted) { dismiss(true); return; }
			if (!error) { dismiss(false); return; }
			prepare(error);
			status.focus();
		}));
		this._register(toDisposable(() => {
			running?.abort();
			finishApproval(false);
			dialog.close();
		}));
	}
}
