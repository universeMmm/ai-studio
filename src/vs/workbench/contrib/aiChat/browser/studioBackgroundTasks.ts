/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, getActiveElement } from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { DisposableStore, type IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import type { BackgroundTask, IStudioBackgroundTasks } from '../../../../platform/ai/common/backgroundTasks.js';
import type { ICommandService } from '../../../../platform/commands/common/commands.js';
import type { IChatService } from '../../chat/common/chatService/chatService.js';
import type { IChatModel } from '../../chat/common/model/chatModel.js';
import type { ChatWidget } from '../../chat/browser/widget/chatWidget.js';
import './media/studioBackgroundTasks.css';

function ready(task: BackgroundTask): boolean {
	return task.status === 'completed' && !!task.text && !task.collected;
}

function order(task: BackgroundTask): number {
	if (task.status === 'waiting') { return 0; }
	if (task.status === 'running' || task.status === 'stopping') { return 1; }
	return ready(task) ? 2 : 3;
}

/** Only show tasks whose original request is still visible in this session.
 * A fork can inherit text, but cannot inherit the parent's approvals or results. */
export function studioBackgroundRows(service: IStudioBackgroundTasks, chat: IChatService, model: IChatModel | undefined) {
	if (!model || chat.isLocalSessionDeleted?.(model.sessionResource)) { return []; }
	const session = model.sessionResource.toString();
	const tasks = service.list(session);
	if (!tasks.length) { return []; }
	const turns = new Map<string, number>();
	model.getRequests().forEach((request, index) => {
		if (request.shouldBeRemovedOnSend || request.shouldBeBlocked.get() || !request.response
			|| request.response.shouldBeRemovedOnSend || request.response.shouldBeBlocked.get()) { return; }
		turns.set(request.id, index + 1);
	});
	return tasks.flatMap(task => {
		const turn = turns.get(task.requestId);
		return task.sessionId === session && turn ? [{ task, turn }] : [];
	}).sort((a, b) => order(a.task) - order(b.task) || b.task.startedAt - a.task.startedAt);
}

export function registerStudioBackgroundTasks(widget: ChatWidget, service: IStudioBackgroundTasks, chat: IChatService, commands: ICommandService): IDisposable {
	const store = new DisposableStore();
	const button = $<HTMLButtonElement>('button.studio-background-toggle', { type: 'button' });
	append(button, renderIcon(Codicon.layers));
	const status = append(button, $('span', { 'aria-live': 'polite', 'aria-atomic': 'true' }));
	append(button, renderIcon(Codicon.chevronRight));
	const rows = () => widget.visible ? studioBackgroundRows(service, chat, widget.viewModel?.model) : [];
	const render = () => {
		const tasks = rows();
		if (!tasks.length) {
			const focused = button === getActiveElement();
			button.remove();
			if (focused && widget.visible) { widget.focusInput(); }
			return;
		}
		const waiting = tasks.filter(({ task }) => task.status === 'waiting').length;
		const running = tasks.filter(({ task }) => task.status === 'running' || task.status === 'stopping').length;
		const available = tasks.filter(({ task }) => ready(task)).length;
		const state = waiting ? 'waiting' : running ? 'running' : available ? 'ready' : tasks[0].task.status;
		const label = waiting ? waiting + ' 项待确认' : running ? running + ' 项进行中' : available ? available + ' 项待收取'
			: state === 'interrupted' ? '已中断' : state === 'failed' ? '执行失败' : state === 'cancelled' ? '已取消' : '已完成';
		const text = '后台任务 · ' + label;
		if (text !== status.textContent) {
			button.dataset.state = state;
			status.textContent = text;
			button.title = text + '，查看详情';
		}
		if (!button.parentElement) { widget.inputPart.gettingStartedTipContainerElement.after(button); }
	};
	store.add(addDisposableListener(button, 'click', () => {
		const task = rows()[0]?.task;
		if (task) { void commands.executeCommand('aiStudio.openInspector', 'activity', task.sessionId, task.id).catch(onUnexpectedError); }
	}));
	store.add(addDisposableListener(button, 'keydown', event => {
		event.stopPropagation();
		if (event.key === 'Escape') {
			event.preventDefault();
			widget.focusInput();
		}
	}));
	const changes = store.add(new MutableDisposable());
	const bind = () => {
		changes.value = widget.viewModel?.model.onDidChange(render);
		render();
	};
	store.add(widget.onDidChangeViewModel(bind));
	store.add(widget.onDidShow(render));
	store.add(widget.onDidHide(render));
	store.add(service.onDidChange(render));
	store.add(chat.onDidDisposeSession(render));
	store.add(toDisposable(() => button.remove()));
	bind();
	return store;
}
