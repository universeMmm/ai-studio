/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatSendResult, IChatService } from '../../chat/common/chatService/chatService.js';
import { claimTeamRetryClick } from './studioTeamRetry.js';

function selection(accessor: ServicesAccessor, sessionId: string, requestId: string, id: string) {
	const agent = accessor.get(IAIAgentService);
	const widgets = accessor.get(IChatWidgetService);
	const chat = accessor.get(IChatService);
	const notices = accessor.get(INotificationService);
	const active = () => {
		const widget = widgets.lastFocusedWidget ?? widgets.getAllWidgets().find(w => w.viewModel?.sessionResource.toString() === sessionId);
		const resource = widget?.viewModel?.sessionResource;
		if (!widget || !resource || resource.toString() !== sessionId || chat.isLocalSessionDeleted?.(resource)) { return undefined; }
		const source = chat.getSession(resource)?.getRequests().find(item => item.id === requestId);
		if (!source || source.shouldBeRemovedOnSend || source.shouldBeBlocked.get() || source.response?.shouldBeBlocked.get()) { return undefined; }
		const item = agent.delegations.find(row => row.sessionId === sessionId && row.requestId === requestId && row.id === id);
		return item && { item, resource, widget };
	};
	return { active, notices, agent, chat };
}

export function registerStudioDelegationCommands(): DisposableStore {
	const registrations = new DisposableStore();
	registrations.add(CommandsRegistry.registerCommand('aiStudio.messageDelegation', async (accessor, sessionId: string, requestId: string, id: string) => {
		const { active, notices, agent } = selection(accessor, sessionId, requestId, id);
		const target = active();
		if (target?.item.status !== 'running') { notices.warn('子任务已不可用。'); return false; }
		const text = await accessor.get(IQuickInputService).input({
			title: '发给 ' + target.item.name, placeHolder: '只发给此子任务',
			validateInput: async value => !value.trim() ? '请输入消息。' : value.length > 4096 ? '消息请控制在 4096 个字符内。' : undefined,
		});
		if (!text) { return false; }
		if (active()?.item.status !== 'running' || !await agent.messageDelegation(sessionId, requestId, id, text)) {
			notices.warn('消息未送达，请检查子任务状态和消息权限。');
			return false;
		}
		return true;
	}));
	registrations.add(CommandsRegistry.registerCommand('aiStudio.retryDelegation', async (accessor, sessionId: string, requestId: string, id: string, click?: object) => {
		const { active, notices, agent, chat } = selection(accessor, sessionId, requestId, id);
		const target = active();
		const retry = { sourceRequestId: requestId, id };
		const studioTeamSubmission = claimTeamRetryClick(click, target?.item);
		if ((target?.item.member || click !== undefined) && !studioTeamSubmission) {
			if (click !== undefined) { notices.warn('任务已变化或点击已过期，请重新核对。'); }
			return false;
		}
		if (!target?.item.retryable || !agent.delegationRetryTarget(sessionId, retry)) {
			notices.warn('原任务已变化，无法单独重试。');
			return false;
		}
		const { member, status, name } = target.item;
		const message = member ? (status === 'blocked' ? '继续' : '重试') + '团队任务「' + member.role + '」' : '重试只读子任务「' + name + '」';
		const result = await chat.sendRequest(target.resource, message, {
			studioDelegationRetry: retry,
			userSelectedTools: target.widget.getModeRequestOptions().userSelectedTools,
			...(studioTeamSubmission && { studioTeamSubmission }),
		});
		if (!ChatSendResult.isSent(result)) { notices.warn('请等当前请求结束后再重试。'); return false; }
		return true;
	}));
	return registrations;
}
