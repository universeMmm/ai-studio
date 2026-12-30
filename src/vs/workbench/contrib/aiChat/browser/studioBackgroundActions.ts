/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { renderAsPlaintext } from '../../../../base/browser/markdownRenderer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { escapeIcons } from '../../../../base/common/iconLabels.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { Range } from '../../../../editor/common/core/range.js';
import { BackgroundApproval, BackgroundTask, IStudioBackgroundTasks } from '../../../../platform/ai/common/backgroundTasks.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { studioApproval } from './studioApproval.js';
import { studioBackgroundRows } from './studioBackgroundTasks.js';
import { studioToolConfirmation, visibleToolArgument as visible } from './studioToolConfirmation.js';

/** These actions are reachable only from the task inspector, never through
 * an extension command. The host checks ownership and the decision ID again. */
export class StudioBackgroundActions extends Disposable {
	private readonly decision = this._register(new MutableDisposable<DisposableStore>());

	constructor(
		@IStudioBackgroundTasks private readonly tasks: IStudioBackgroundTasks,
		@IChatWidgetService private readonly widgets: IChatWidgetService,
		@IChatService private readonly chat: IChatService,
		@IDialogService private readonly dialogs: IDialogService,
		@IQuickInputService private readonly quick: IQuickInputService,
		@ICommandService private readonly commands: ICommandService,
	) { super(); }

	private current(owner: BackgroundTask) {
		if (this._store.isDisposed) { return; }
		const widget = this.widgets.lastFocusedWidget;
		const model = widget?.viewModel?.model;
		if (!widget || !model || model.sessionResource.toString() !== owner.sessionId) { return; }
		const task = studioBackgroundRows(this.tasks, this.chat, model).find(row =>
			row.task.requestId === owner.requestId && row.task.id === owner.id)?.task;
		return task && { task, widget, model };
	}

	stop(owner: BackgroundTask): void {
		const current = this.current(owner);
		if (current) { this.tasks.stop(current.task); }
	}

	collect(owner: BackgroundTask): void {
		const current = this.current(owner);
		if (!current) { return; }
		const { task, widget } = current;
		if (task.status !== 'completed' || task.collected || !task.text) { return; }
		if (widget.input !== widget.inputPart) { throw new Error('请先结束对历史消息的编辑，再将结果加入草稿。'); }
		const editor = widget.inputEditor;
		const input = editor.getModel();
		if (!input) { return; }
		const text = (input.getValueLength() ? '\n\n' : '') + '后台任务「' + visible(task.name) + '」的结果\n' + task.text;
		editor.pushUndoStop();
		if (!editor.executeEdits('studio.background.collect', [{ range: Range.fromPositions(input.getFullModelRange().getEndPosition()), text }])) { return; }
		editor.pushUndoStop();
		this.tasks.collect(task);
		widget.focusInput();
		editor.setPosition(input.getFullModelRange().getEndPosition());
		editor.revealPositionInCenterIfOutsideViewport(input.getFullModelRange().getEndPosition());
	}

	/** Close pending prompts when the originating session, request or approval
	 * goes away. Re-check after awaiting the UI as a prompt can already be queued. */
	private async decide(owner: BackgroundTask, id: string | undefined, run: (task: BackgroundTask, token: CancellationToken) => Promise<void>): Promise<void> {
		const current = this.current(owner);
		if (!current || this.decision.value) { return; }
		const { task, widget, model } = current;
		const valid = () => {
			const now = this.current(task);
			return now?.widget === widget && now.model === model && now.task.status === task.status
				&& (!id || now.task.approvals.some(item => item.id === id));
		};
		if (!valid()) { return; }
		const listeners = this.decision.value = new DisposableStore();
		const source = new CancellationTokenSource();
		const check = () => { if (!valid()) { source.cancel(); } };
		listeners.add(toDisposable(() => source.dispose(true)));
		listeners.add(widget.onDidHide(() => source.cancel()));
		listeners.add(widget.onDidChangeViewModel(check));
		listeners.add(model.onDidChange(check));
		listeners.add(this.widgets.onDidChangeFocusedSession(check));
		listeners.add(this.chat.onDidDisposeSession(check));
		listeners.add(this.tasks.onDidChange(check));
		try { await run(task, source.token); }
		finally { this.decision.clear(); }
	}

	restart(owner: BackgroundTask): Promise<void> {
		return this.decide(owner, undefined, async (task, token) => {
			if (task.status !== 'interrupted' && task.status !== 'failed' && task.status !== 'cancelled') { return; }
			const result = await this.dialogs.prompt({
				type: 'warning', custom: { disableCommandD: true }, token,
				message: '重新发起后台任务「' + visible(task.name) + '」？',
				detail: [
					'将从头执行，已完成的操作可能重复。请先核对文件变更。',
					'模型　' + visible(task.provider) + ' / ' + visible(task.model),
					task.cwd && '工作目录　' + visible(task.cwd),
					'将再次发送的原始输入\n' + task.prompt,
				].filter(Boolean).join('\n\n'),
				buttons: [
					{ label: '取消', run: () => 'cancel' },
					{ label: '检查变更', run: () => 'changes' },
					{ label: '重新发起', run: () => 'restart' },
				],
			});
			if (token.isCancellationRequested || this.current(task)?.task.status !== task.status) { return; }
			if (result.result === 'changes') {
				await this.commands.executeCommand('aiStudio.openInspector', 'changes', task.sessionId, task.requestId);
			} else if (result.result === 'restart') {
				await this.tasks.restart(task);
			}
		});
	}

	review(owner: BackgroundTask, id: string, decline = false): Promise<void> {
		return this.decide(owner, id, async (task, token) => {
			const approval = task.approvals.find(item => item.id === id);
			if (task.status !== 'waiting' || !approval) { return; }
			if (approval.kind === 'review' && !decline) {
				await this.tasks.review(task, id);
				return;
			}
			const answer = decline ? '' : await this.ask(task, approval, token);
			if (answer !== undefined && !token.isCancellationRequested && this.current(task)?.task.approvals.some(item => item.id === id)) {
				this.tasks.answer(task, id, answer);
			}
		});
	}

	private async ask(task: BackgroundTask, approval: BackgroundApproval, token: CancellationToken): Promise<string | undefined> {
		const name = '后台任务「' + visible(task.name) + '」';
		const confirm = async (message: string, detail: string) => {
			const result = await this.dialogs.prompt({
				type: 'question', custom: { disableCommandD: true }, token, message, detail: name + '\n\n' + detail,
				buttons: [
					{ label: '稍后决定', run: () => 'defer' },
					{ label: '拒绝', run: () => '' },
					{ label: '仅允许一次', run: () => 'allow-once' },
				],
			});
			return result.result === 'defer' ? undefined : result.result;
		};
		if (approval.kind === 'command') {
			const { command, cwd, scope } = approval;
			const { title, message, disclaimer } = studioApproval({ ...scope, command, cwd }).confirmationMessages;
			// The Markdown renderer truncates long messages. Fall back to complete
			// literal arguments instead of showing a shortened command or path.
			const detail = message.value.length > 100_000 || disclaimer.value.length > 100_000
				? visible(JSON.stringify({ command, cwd, scope }))
				: renderAsPlaintext(message) + '\n\n' + renderAsPlaintext(disclaimer);
			return confirm(title, detail);
		}
		if (approval.kind === 'delete') {
			const { root, path, bytes } = approval.target;
			return confirm('允许删除这个文件吗？', '项目目录　' + visible(root) + '\n文件　' + visible(path) + '\n大小　' + bytes + ' 字节\n\n将直接删除文件。请先确认已保留需要的内容。');
		}
		if (approval.kind !== 'question') { return ''; }
		const { question } = approval;
		if (question.toolConfirmation) {
			const { message, detail } = studioToolConfirmation(question.toolConfirmation);
			return confirm(message, detail);
		}
		// Only host-generated project / file choices reach this channel. Never
		// infer the selected target from a label or a partially typed path.
		const picks = question.options.map(option => ({
			label: escapeIcons(visible(option.label)), description: escapeIcons(visible(option.description)),
			tooltip: visible(option.description), value: option.description,
		}));
		const picked = await this.quick.pick(picks, { title: name + ' · ' + (question.header || question.question), placeHolder: question.question }, token);
		return picked?.value ?? '';
	}
}
