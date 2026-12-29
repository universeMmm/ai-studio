/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { renderAsPlaintext } from '../../../../../base/browser/markdownRenderer.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import type { URI } from '../../../../../base/common/uri.js';
import { localize } from '../../../../../nls.js';
import type { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { defaultButtonStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import type { IChatRequestSessionReferenceVariableEntry } from '../../common/attachments/chatVariableEntries.js';
import { createSessionExcerpt, createWholeSessionReference, excerptLabel, excerptRangeLabel, excerptText, type IStudioSessionMessage, listExcerptSessions, MAX_STUDIO_SESSION_CHARS, readExcerptMessages, resolveSessionExcerpt } from '../../common/attachments/studioSessionExcerpt.js';
import { IChatService } from '../../common/chatService/chatService.js';
import type { IChatWidget } from '../chat.js';
import '../widget/media/studioSessionExcerpt.css';

type Selection = { start: number; end: number };

async function selectRange(quickInput: IQuickInputService, message: IStudioSessionMessage, token: CancellationToken, previous?: Selection): Promise<Selection | 'change' | undefined> {
	const store = new DisposableStore();
	try {
		const picker = store.add(quickInput.createQuickWidget());
		picker.title = localize('studio.excerpt.select', '选择会话片段 · {0}', excerptLabel(message));
		const panel = dom.$('.studio-session-excerpt');
		const hint = localize('studio.excerpt.hint', '选中的文字及其中的会话引用将作为本轮资料，较长内容会分批读取。');
		dom.append(panel, dom.$('div', {}, hint));
		const text = dom.append(panel, dom.$<HTMLTextAreaElement>('textarea', { 'aria-label': hint, readonly: 'readonly' }));
		text.value = message.text;
		const footer = dom.append(panel, dom.$('.studio-excerpt-actions'));
		const status = dom.append(footer, dom.$('span', { 'aria-live': 'polite' }));
		const change = store.add(new Button(footer, { ...defaultButtonStyles, secondary: true }));
		change.label = localize('studio.excerpt.change', '换一条消息');
		const accept = store.add(new Button(footer, { ...defaultButtonStyles }));
		accept.label = previous ? localize('studio.excerpt.replace', '替换片段') : localize('studio.excerpt.add', '加入本轮');
		const selected = () => ({ start: text.selectionStart, end: text.selectionEnd });
		const update = () => {
			const { start, end } = selected();
			const fragment = excerptText(message.text, start, end);
			const over = !!fragment && fragment.length > MAX_STUDIO_SESSION_CHARS;
			accept.enabled = !!fragment && !over;
			status.classList.toggle('over-budget', over);
			status.textContent = over ? localize('studio.excerpt.tooLong', '超过单轮读取上限，请缩短选段')
				: fragment ? localize('studio.excerpt.selectedRange', '已选{0}', excerptRangeLabel(message.text, start, end)) : localize('studio.excerpt.empty', '尚未选择');
		};
		const result = new Promise<Selection | 'change' | undefined>(resolve => {
			store.add(picker.onDidHide(() => resolve(undefined)));
			store.add(token.onCancellationRequested(() => picker.hide()));
			store.add(change.onDidClick(() => resolve('change')));
			store.add(accept.onDidClick(() => { if (accept.enabled) { resolve(selected()); } }));
			store.add(dom.addDisposableListener(text, 'selectionchange', update));
			store.add(dom.addDisposableListener(text, 'select', update));
			store.add(dom.addDisposableListener(panel, 'keydown', e => {
				if (e.key === 'Escape') { e.preventDefault(); picker.hide(); }
				if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && accept.enabled) { e.preventDefault(); resolve(selected()); }
			}));
		});
		picker.widget = panel;
		picker.show();
		text.focus();
		text.setSelectionRange(previous?.start ?? 0, previous?.end ?? 0);
		update();
		return await result;
	} finally { store.dispose(); }
}

export async function pickStudioSessionExcerpt(accessor: ServicesAccessor, widget: IChatWidget, isCurrent: () => boolean, previous?: IChatRequestSessionReferenceVariableEntry): Promise<void> {
	const current = widget.viewModel?.sessionResource;
	if (!current || !isCurrent()) { return; }
	const source = { current, chat: accessor.get(IChatService), plainText: renderAsPlaintext };
	const quickInput = accessor.get(IQuickInputService);
	const notifications = accessor.get(INotificationService);
	const store = new DisposableStore();
	const cancellation = store.add(new CancellationTokenSource());
	const token = cancellation.token;
	store.add(widget.onDidHide(() => cancellation.cancel()));
	store.add(widget.onDidChangeViewModel(() => cancellation.cancel()));
	let selected = previous?.value;
	const peers = source.chat.studioPeers;
	let workspaceName = previous?.studioWorkspaceName;
	const add = (attachment: IChatRequestSessionReferenceVariableEntry) => {
		const resource = attachment.value;
		if (!isCurrent() || token.isCancellationRequested || source.chat.isLocalSessionDeleted?.(resource)) { return; }
		if (resource.scheme === 'ai-studio-session') {
			if (!peers || !workspaceName || peers.isUnavailable(resource)) { return; }
			peers.allow(resource, attachment.id);
			if (!peers.includes(resource, attachment.id)) {
				notifications.warn(localize('studio.excerpt.saveFailed', '无法保存本次选择，未加入引用。'));
				return;
			}
			attachment = { ...attachment, studioWorkspaceName: workspaceName };
		}
		widget.attachmentModel.updateContext(previous ? [previous.id] : [], [attachment]);
		widget.focusInput();
	};
	if (peers) {
		store.add(peers.onDidInvalidate(resources => {
			if (selected && peers.isUnavailable(selected) && resources.some(r => r.toString() === selected?.toString())) {
				cancellation.cancel();
				notifications.warn(localize('studio.excerpt.workspaceClosed', '来源工作区不可用，已关闭预览。'));
			}
		}));
	}
	store.add(source.chat.onDidDisposeSession(event => {
		// Releasing an idle model also fires the event. Only explicit deletion revokes the preview.
		if (selected && event.sessionResources.some(item => item.toString() === selected?.toString()) && source.chat.isLocalSessionDeleted?.(selected)) {
			cancellation.cancel();
			notifications.warn(localize('studio.excerpt.deletedPreview', '来源已删除，已关闭片段预览。'));
		}
	}));
	try {
		let review = previous && await resolveSessionExcerpt(source, previous, token, 3 * MAX_STUDIO_SESSION_CHARS);
		if (previous && source.chat.isLocalSessionDeleted?.(previous.value) && !token.isCancellationRequested) {
			notifications.warn(localize('studio.excerpt.deleted', '来源已删除，请重新选择会话和消息。'));
		} else if (previous && !review && !token.isCancellationRequested) {
			notifications.warn(localize('studio.excerpt.stale', '原片段已失效，请重新选择会话和消息。'));
		}
		while (isCurrent() && !token.isCancellationRequested) {
			let resource;
			let message: IStudioSessionMessage;
			let range;
			if (previous && review && review !== 'overBudget') {
				resource = previous.value;
				message = review.message;
				range = previous.excerpt;
				review = undefined;
			} else {
				selected = undefined;
				workspaceName = undefined;
				const sessions = await listExcerptSessions(source);
				if (token.isCancellationRequested) { return; }
				if (!sessions.length && !peers) {
					notifications.info(localize('studio.excerpt.noSessions', '当前项目还没有可引用的其他会话。'));
					return;
				}
				const row = (item: { title: string; lastMessageDate: number; sessionResource: URI }) => ({
					label: item.title, description: new Date(item.lastMessageDate).toLocaleString(), resource: item.sessionResource
				});
				const choicesHere: { label: string; description: string; resource?: URI }[] = sessions.map(row);
				if (peers) {
					choicesHere.push({ label: localize('studio.excerpt.switch', '切换来源工作区…'), description: localize('studio.excerpt.opened', '其他已打开的本机项目') });
				}
				let session = await quickInput.pick(choicesHere, { title: localize('studio.excerpt.sessions', '选择当前项目中的会话') }, token);
				if (!session || token.isCancellationRequested) { return; }
				if (!session.resource && peers) {
					const workspaces = await peers.workspaces();
					if (token.isCancellationRequested) { return; }
					if (!workspaces.length) {
						notifications.info(localize('studio.excerpt.noWindows', '请在另一个窗口用同一配置打开来源项目。'));
						continue;
					}
					const workspace = await quickInput.pick(workspaces.map(w => ({
						id: w.id, label: w.name, description: workspaces.some(other => other !== w && other.name === w.name) ? w.id.slice(0, 8) : undefined
					})), { title: localize('studio.excerpt.workspace', '选择来源工作区') }, token);
					if (!workspace || token.isCancellationRequested) { return; }
					const other = await peers.list(workspace.id);
					if (token.isCancellationRequested) { return; }
					if (!other.length) {
						notifications.info(localize('studio.excerpt.noPeerHistory', '来源工作区不可用，或没有可引用的会话。'));
						continue;
					}
					workspaceName = workspace.description
						? workspace.label.slice(0, 69).trimEnd() + ' · ' + workspace.description
						: workspace.label;
					session = await quickInput.pick(other.map(row), {
						title: localize('studio.excerpt.otherSessions', '选择「{0}」中的会话', workspaceName),
						placeHolder: localize('studio.excerpt.readOnly', '仅引用对话，文件操作和命令仍在当前工作区执行')
					}, token);
				}
				if (!session?.resource || token.isCancellationRequested) { return; }
				resource = session.resource;
				selected = resource;
				const messages = await readExcerptMessages(source, resource, token);
				if (token.isCancellationRequested) { return; }
				if (!messages.length) {
					notifications.warn(localize('studio.excerpt.noMessages', '来源不可用，或没有可引用的消息。'));
					return;
				}
				const choices = messages.reverse().map(item => ({
					label: excerptLabel(item), description: item.text.slice(0, 110).replace(/\s+/g, ' '), message: item
				}));
				const picked = await quickInput.pick([...choices, {
					label: localize('studio.excerpt.whole', '引用整个会话'),
					description: localize('studio.excerpt.wholeDescription', '发送时读取全部可见消息和嵌套引用，超出窗口会分批读取'),
					message: undefined
				}], { title: localize('studio.excerpt.message', '选择要引用的消息或整个会话'), matchOnDescription: true }, token);
				if (!picked || token.isCancellationRequested) { return; }
				if (!picked.message) {
					add(await createWholeSessionReference(resource));
					return;
				}
				message = picked.message;
			}
			const choice = await selectRange(quickInput, message, token, range);
			if (!choice) { return; }
			if (choice === 'change') { continue; }
			const attachment = await createSessionExcerpt(resource, message, choice.start, choice.end, true);
			if (!isCurrent() || token.isCancellationRequested || source.chat.isLocalSessionDeleted?.(resource)) { return; }
			if (!attachment) {
				notifications.warn(localize('studio.excerpt.invalid', '片段未加入。请重新选择有效的正文。'));
				return;
			}
			add(attachment);
			return;
		}
	} catch {
		if (!token.isCancellationRequested) { notifications.warn(localize('studio.excerpt.failed', '无法读取会话，片段未加入。')); }
	} finally { store.dispose(); }
}
