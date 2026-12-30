/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore, type IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import type { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { isReadOnlySupplement } from '../../../../platform/ai/common/agentExecution.js';
import type { ChatWidget } from '../../chat/browser/widget/chatWidget.js';
import { type ExecutionAnnouncement, StudioExecutionAnnouncements } from './studioExecutionAnnouncement.js';
import './media/studioExecutionControls.css';

const $ = dom.$;
const announcements = new StudioExecutionAnnouncements();

/** A supplement belongs to one live execution. It never goes through the
 * chat input model, its history, attachments or pending message queue. */
export function registerStudioExecutionControls(widget: ChatWidget, agent: IAIAgentService): IDisposable {
	const store = new DisposableStore();
	// The controls disappear when a run ends. Keep their only live region
	// mounted across this change so terminal updates reach assistive technology.
	const live = dom.append(widget.domNode, $('span.studio-execution-announcement', { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' }));
	const publish = (announcement: ExecutionAnnouncement | undefined) => {
		if (!announcement) { return; }
		live.dataset.state = announcement.state;
		live.textContent = announcement.text;
	};
	const clear = () => {
		delete live.dataset.state;
		live.textContent = '';
	};
	const row = $('.studio-execution-controls', { role: 'group', 'aria-label': localize('studio.execution', '本轮执行') });
	const status = dom.append(row, $('span.studio-execution-status', { tabindex: -1 }));
	const pause = dom.append(row, $<HTMLButtonElement>('button.studio-execution-pause', {
		type: 'button', title: localize('studio.execution.pauseHint', '当前步骤结束后暂停'),
	}));
	dom.append(pause, renderIcon(Codicon.debugPause), $('span', undefined, localize('studio.execution.pause', '暂停')));
	const supplement = dom.append(row, $<HTMLInputElement>('input.studio-execution-supplement', {
		type: 'text', autocomplete: 'off', placeholder: localize('studio.execution.placeholder', '补充要求（可选）'),
		'aria-label': localize('studio.execution.supplement', '补充要求，按回车继续'),
	}));
	const option = dom.append(row, $('label.studio-execution-option', { title: localize('studio.execution.limit', '本轮后续步骤仅允许只读操作') }));
	const readOnly = dom.append(option, $<HTMLInputElement>('input.studio-execution-readonly', { type: 'checkbox' }));
	dom.append(option, $('span', undefined, localize('studio.execution.readOnly', '只读')));
	const resume = dom.append(row, $<HTMLButtonElement>('button.studio-execution-resume', { type: 'button' }));
	dom.append(resume, renderIcon(Codicon.play), $('span', undefined, localize('studio.execution.resume', '继续')));
	const explanation = localize('studio.execution.audience', '补充将随对话模型、成员和子代理的后续请求发送。');
	const recipients = $('span.studio-execution-recipients', { id: 'studio-team-update-' + generateUuid() }, explanation);
	const audience = dom.append(row, $('small.studio-execution-audience', { title: explanation },
		renderIcon(Codicon.organization), recipients, $('span.studio-execution-compact', { 'aria-hidden': 'true' }, localize('studio.execution.shared', '与团队共享'))));

	let executionId: string | undefined;
	let selectedReadOnly = false;
	const updateOption = () => {
		const locked = agent.execution?.readOnly || isReadOnlySupplement(supplement.value.trim());
		readOnly.checked = locked || selectedReadOnly;
		readOnly.disabled = locked;
	};
	const current = () => {
		const execution = agent.execution;
		const model = widget.viewModel;
		return widget.visible && model && execution?.requestId && execution.sessionId === model.sessionResource.toString()
			&& execution.requestId === model.model.lastRequest?.id ? execution : undefined;
	};
	const render = () => {
		const execution = current();
		const focused = row.contains(dom.getActiveElement());
		const previous = row.dataset.state;
		// Detach on session switches, retaining an unfinished supplement only
		// while its original execution is still paused.
		if (agent.execution?.id !== executionId || agent.execution?.state !== 'paused') {
			supplement.value = '';
			selectedReadOnly = false;
		}
		executionId = agent.execution?.id;
		if (!execution) {
			row.remove();
			if (focused && widget.visible && !agent.execution) { widget.focusInput(); }
			return;
		}

		// ChatInputPart observes the height of this container. Keep the row
		// out of the native toolbar and out of the editor's keyboard scope.
		if (!row.parentElement) { widget.inputPart.gettingStartedTipContainerElement.after(row); }
		const { state } = execution;
		row.dataset.state = state;
		row.classList.toggle('waiting-for-approval', agent.status === 'waiting_for_approval');
		const paused = state === 'paused';
		pause.hidden = state !== 'running';
		supplement.hidden = option.hidden = resume.hidden = !paused;
		audience.hidden = !paused || !execution.team;
		if (audience.hidden) { supplement.removeAttribute('aria-describedby'); }
		else { supplement.setAttribute('aria-describedby', recipients.id); }
		updateOption();
		const label = state === 'pausing' ? localize('studio.execution.pausing', '正在暂停')
			: state === 'stopping' ? localize('studio.execution.stopping', '正在停止')
			: paused ? localize('studio.execution.paused', '已暂停')
			: agent.status === 'waiting_for_approval' ? localize('studio.execution.awaiting', '等待确认')
			: execution.readOnly ? localize('studio.execution.runningReadOnly', '只读执行中')
			: localize('studio.execution.running', '执行中');
		if (status.textContent !== label) { status.textContent = label; }
		if (focused && previous !== state) {
			(paused ? supplement : state === 'running' ? pause : status).focus({ preventScroll: true });
		}
		const response = widget.viewModel?.model.lastRequest?.response;
		if (response) { publish(announcements.progress(response, execution, agent.status)); }
	};

	const continueExecution = () => {
		const execution = current();
		if (execution?.state !== 'paused' || execution.id !== executionId) { return; }
		const text = supplement.value.trim();
		const locked = execution.readOnly || readOnly.checked;
		agent.resume(execution.id, text || locked ? { text: text || undefined, readOnly: locked } : undefined);
	};
	store.add(dom.addDisposableListener(pause, 'click', () => {
		const execution = current();
		if (execution?.state === 'running' && execution.id === executionId) { agent.pause(execution.id); }
	}));
	store.add(dom.addDisposableListener(resume, 'click', continueExecution));
	store.add(dom.addDisposableListener(supplement, 'input', updateOption));
	store.add(dom.addDisposableListener(readOnly, 'change', () => { selectedReadOnly = readOnly.checked; }));
	store.add(dom.addDisposableListener(row, 'keydown', (event: KeyboardEvent) => {
		event.stopPropagation();
		if (event.isComposing) { return; }
		if (event.key === 'Escape') {
			event.preventDefault();
			widget.focusInput();
		} else if (event.key === 'Enter' && (event.target === supplement || event.repeat)) {
			event.preventDefault();
			if (!event.repeat) { continueExecution(); }
		}
	}));
	const requestListener = store.add(new MutableDisposable());
	const responseListener = store.add(new MutableDisposable());
	const bindResponse = () => {
		clear();
		const response = widget.viewModel?.model.lastRequest?.response;
		responseListener.value = response?.onDidChange(event => {
			if (event.reason !== 'completedRequest' || !widget.visible || current() || response !== widget.viewModel?.model.lastRequest?.response
				|| response.agent?.id !== 'ai-studio.chat' || response.isStale) { return; }
			// An attachment check or a rejected request can finish before
			// the agent even starts. Do not infer success from a chat reply.
			const earlyExit = response.isCanceled ? 'cancelled' : response.result?.errorDetails ? 'failed' : undefined;
			publish(announcements.finish(response, agent.lastResult, earlyExit));
		});
		render();
	};
	const bindSession = () => {
		requestListener.value = widget.viewModel?.model.onDidChange(event => {
			if (event.kind === 'addRequest' || event.kind === 'removeRequest') { bindResponse(); }
		});
		bindResponse();
	};
	store.add(widget.onDidChangeViewModel(bindSession));
	store.add(widget.onDidShow(render));
	store.add(widget.onDidHide(() => { clear(); render(); }));
	store.add(agent.onDidChangeExecution(() => {
		render();
		const response = widget.visible && widget.viewModel?.model.lastRequest?.response;
		if (response && !agent.execution) { publish(announcements.finish(response, agent.lastResult)); }
	}));
	store.add(agent.onDidChangeStatus(render));
	store.add(toDisposable(() => { row.remove(); live.remove(); }));
	bindSession();
	return store;
}
