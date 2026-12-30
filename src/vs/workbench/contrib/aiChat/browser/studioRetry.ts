/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderAsPlaintext } from '../../../../base/browser/markdownRenderer.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { hash } from '../../../../base/common/hash.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { type InputSource, readInputRecord } from '../../../../platform/ai/common/inputRecord.js';
import { formatStudioPdfRange } from '../../../../platform/ai/common/studioPdf.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IWorkingCopyService } from '../../../services/workingCopy/common/workingCopyService.js';
import { pickStudioFileSelection } from '../../chat/browser/attachments/studioFileSelectionPicker.js';
import { pickStudioPdfSelection } from '../../chat/browser/attachments/studioPdfSelectionPicker.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { ChatContextKeys } from '../../chat/common/actions/chatContextKeys.js';
import { IChatRequestVariableEntry, toFileVariableEntry } from '../../chat/common/attachments/chatVariableEntries.js';
import { describeStudioDraft, fileSelectionTarget, pdfSelectionTarget } from '../../chat/common/attachments/studioFileSelection.js';
import { ChatSendResult, IChatService } from '../../chat/common/chatService/chatService.js';
import { localChatSessionType } from '../../chat/common/chatSessionsService.js';
import type { IChatRequestModel } from '../../chat/common/model/chatModel.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';
import { isRequestVM } from '../../chat/common/model/chatViewModel.js';
import { getPromptText } from '../../chat/common/requestParser/chatParserTypes.js';
import { MAX_TEXT_BYTES, resolveStudioAttachments } from './studioAttachments.js';
import { isRetryFile, restoreRetrySources, retryEntries, retryNeedsReview, type RetrySource } from './studioRetryDraft.js';
import './media/studioRetry.css';

const $ = dom.$;
const studioAgentId = 'ai-studio.chat';
const activeDrafts = new WeakSet<IChatRequestModel>();

function eligibleRecord(request: IChatRequestModel) {
	const response = request.response;
	if (request.isSystemInitiated || request.shouldBeBlocked.get() || !response?.isComplete || response.isCanceled
		|| response.agent?.id !== studioAgentId || response.shouldBeBlocked.get()) { return undefined; }
	const record = readInputRecord(response.result?.metadata?.studioInput, request.session.sessionResource.toString(), request.id);
	return record?.readOnlyEligible === true && !record.cancelled && !record.limited ? record : undefined;
}

function rowChange(row: RetrySource, source?: InputSource): string {
	const original = row.original;
	if (row.removed) { return localize('studio.retry.removed', '已移除'); }
	if (!row.entry || !source || source.treatment === 'omitted') { return localize('studio.retry.unresolved', '待处理'); }
	if (!original) { return localize('studio.retry.added', '新增'); }
	if (original.pdf && (original.pdf.range.start !== source.pdf?.range.start || original.pdf.range.end !== source.pdf?.range.end)) {
		return localize('studio.retry.pdfChanged', '已改选 · 原为{0}', formatStudioPdfRange(original.pdf.range));
	}
	if (source.identity !== original.identity) {
		return original.line ? localize('studio.retry.newRange', '已改选 · 原第 {0}–{1} 行', original.line, original.endLine ?? original.line)
			: localize('studio.retry.wasFile', '已改选 · 原为整个文件');
	}
	if (row.accepted) { return localize('studio.retry.updated', '已更新'); }
	if (original.bytes !== source.bytes || original.treatment !== source.treatment) {
		return localize('studio.retry.budgetChanged', '上次加入 {0} 字节', original.bytes ?? 0);
	}
	return localize('studio.retry.kept', '保留');
}

registerAction2(class extends Action2 {
	constructor() {
		const when = ContextKeyExpr.and(ChatContextKeys.isRequest, ChatContextKeys.isPendingRequest.negate(), ChatContextKeys.currentlyEditing.negate(),
			ChatContextKeys.requestInProgress.negate(), ContextKeyExpr.or(ChatContextKeys.chatSessionType.isEqualTo(localChatSessionType), ChatContextKeys.chatSessionType.isEqualTo('')));
		super({
			id: 'aiStudio.retryWithSources', title: localize2('studio.retry.title', '修改资料再试'), icon: Codicon.replace,
			menu: [
				{ id: MenuId.ChatMessageTitle, group: 'navigation', order: 1.5, when },
				{ id: MenuId.ChatContext, group: 'navigation', order: 1.5, when },
			],
		});
	}

	override async run(accessor: ServicesAccessor, item: unknown): Promise<void> {
		if (!isRequestVM(item) || item.pendingKind || !URI.isUri(item.sessionResource) || !LocalChatSessionUri.isLocalSession(item.sessionResource)) { return; }
		const chat = accessor.get(IChatService);
		const session = item.sessionResource;
		const widget = accessor.get(IChatWidgetService).getWidgetBySessionResource(session);
		const view = widget?.viewModel;
		const model = view?.model;
		const request = model?.getRequests().find(r => r.id === item.id);
		if (!widget || !model || !view || !request || chat.getSession(session) !== model || activeDrafts.has(request)) { return; }
		const notifications = accessor.get(INotificationService);
		const record = eligibleRecord(request);
		if (!record) {
			notifications.info(localize('studio.retry.notEligible', '仅支持有只读记录的已完成任务。涉及写入的任务需在隔离环境中重试。'));
			return;
		}
		const agent = accessor.get(IAIAgentService);
		const files = accessor.get(IFileService);
		const labels = accessor.get(ILabelService);
		const dialogs = accessor.get(IFileDialogService);
		const instantiation = accessor.get(IInstantiationService);
		const models = accessor.get(IModelService);
		const workingCopies = accessor.get(IWorkingCopyService);
		const quickInput = accessor.get(IQuickInputService);
		const message = getPromptText(request.message).message;
		const available = () => !agent.isRunning && !view.editing && !model.checkpoint && !model.requestInProgress.get()
			&& !model.getPendingRequests().length && !model.getRequests().some(r => r.shouldBeRemovedOnSend);
		if (!available()) {
			notifications.info(localize('studio.retry.busy', '请先完成当前任务、排队消息或正在编辑的提问。'));
			return;
		}

		const rows = restoreRetrySources(request, record);
		const store = new DisposableStore();
		const cancellation = new CancellationTokenSource();
		const current = () => !cancellation.token.isCancellationRequested && widget.domNode.isConnected && widget.viewModel === view
			&& chat.getSession(session) === model && model.getRequests().includes(request);
		store.add(widget.onDidHide(() => cancellation.cancel()));
		store.add(widget.onDidChangeViewModel(() => cancellation.cancel()));
		store.add(widget.inputEditor.onDidDispose(() => cancellation.cancel()));
		store.add(model.onDidChange(event => {
			if (event.kind === 'removeRequest' || event.kind === 'addRequest') { cancellation.cancel(); }
		}));

		const inspect = async () => {
			const entries = retryEntries(rows);
			const sources: InputSource[] = [];
			await resolveStudioAttachments(entries, files, cancellation.token, {
				getModel: uri => models.getModel(uri), isDirty: uri => workingCopies.isDirty(uri),
			}, { current: session, chat, plainText: renderAsPlaintext }, (source, uri) => {
				if (uri) { source.resource = hash(uri.toString()); }
				sources.push(source);
			});
			const byIndex = new Map(sources.map(source => [source.variable, source]));
			const preview = describeStudioDraft(entries, MAX_TEXT_BYTES, sources);
			return { entries, sources, preview, byIndex };
		};

		const picker = store.add(quickInput.createQuickWidget());
		picker.title = localize('studio.retry.dialog', '修改资料再试');
		const panel = $('.studio-retry-dialog', { role: 'group', 'aria-label': picker.title });
		const heading = dom.append(panel, $('.studio-retry-heading'));
		dom.append(heading, renderIcon(Codicon.lock), $('span', {}, localize('studio.retry.mode', '只读 · 保留原结果')));
		const question = dom.append(panel, $('.studio-retry-question', { tabindex: 0 }, message));
		const bar = dom.append(panel, $('.studio-retry-bar'));
		const summary = dom.append(bar, $('strong'));
		const list = dom.append(panel, $('.studio-retry-sources'));
		const status = dom.append(panel, $('.studio-retry-status', { role: 'status', 'aria-live': 'polite', tabindex: -1 }));
		const footer = dom.append(panel, $('.studio-retry-footer'));
		const actions = store.add(new DisposableStore());
		const button = (parent: HTMLElement, name: string, text: string, listener: () => void, owner = store) => {
			const elem = dom.append(parent, $<HTMLButtonElement>('button.studio-retry-' + name, { type: 'button' }, text));
			owner.add(dom.addDisposableListener(elem, 'click', listener));
			return elem;
		};
		let delegated = false;
		let checking = false;
		let snapshot: Awaited<ReturnType<typeof inspect>> | undefined;
		const add = button(bar, 'add', localize('studio.retry.add', '添加文件'), () => void chooseFile());
		add.prepend(renderIcon(Codicon.add));
		const cancel = button(footer, 'cancel', localize('studio.retry.cancel', '取消'), () => picker.hide());
		const submit = button(footer, 'submit', localize('studio.retry.submit', '只读再试'), () => void check(true));
		const show = () => {
			picker.widget = panel;
			picker.show();
			add.focus();
		};

		// A child picker temporarily owns the workbench quick-input surface.
		// Returning from it never accepts, edits or restores the main composer.
		const delegate = async (select: () => Promise<void>) => {
			if (checking || delegated || !current()) { return; }
			delegated = true;
			picker.hide();
			picker.widget = undefined;
			try { await select(); }
			catch { if (current()) { notifications.warn(localize('studio.retry.pickFailed', '未能添加资料，请重新选择本地文件。')); } }
			finally {
				delegated = false;
				if (current()) { show(); await check(false); }
			}
		};
		const chooseFile = () => delegate(async () => {
			const selected = await dialogs.showOpenDialog({
				title: localize('studio.retry.select', '选择本地文件'), canSelectFiles: true, canSelectFolders: false, canSelectMany: true,
				availableFileSystems: [Schemas.file],
			});
			if (!current()) { return; }
			for (const uri of selected ?? []) {
				if (!isRetryFile(uri)) { notifications.warn(localize('studio.retry.localOnly', '仅支持可访问的本地文件。')); continue; }
				const entry = toFileVariableEntry(uri);
				if (retryEntries(rows).some(other => other.id === entry.id)) { continue; }
				rows.push({ entry });
			}
		});
		const selectRange = (row: RetrySource, entry: IChatRequestVariableEntry) => delegate(async () => {
			const pick = pdfSelectionTarget(entry) ? pickStudioPdfSelection : pickStudioFileSelection;
			await instantiation.invokeFunction(pick, widget, current, entry, {
				entries: retryEntries(rows),
				replace: selected => {
					if (current() && row.entry === entry) {
						row.entry = selected;
						row.accepted = undefined;
						// An explicit selection can reuse the same line/column coordinates
						// on a newer version, so an id change alone is insufficient.
						row.selectedRange = true;
					}
				}
			});
		});

		const render = (result: Awaited<ReturnType<typeof inspect>>, changed: boolean) => {
			actions.clear();
			const scroll = list.scrollTop;
			dom.clearNode(list);
			const { entries, byIndex, preview } = result;
			const count = rows.filter(row => !row.removed).length;
			dom.reset(summary, $('span', {}, localize('studio.retry.sources', '本次资料')), $('small', {}, localize('studio.retry.sourceCount', '{0} 项', count)));
			let pdfWarning: string | undefined;
			if (!rows.length) { dom.append(list, $('.studio-retry-empty', {}, localize('studio.retry.empty', '原提问没有手动添加的资料。'))); }
			let blocked = false;
			for (const row of rows) {
				const { entry, original } = row;
				const index = entry ? entries.indexOf(entry) : -1;
				const source = byIndex.get(index);
				if (!row.accepted && source && source.treatment !== 'omitted' && (!original || row.selectedRange)) {
					row.accepted = source;
					row.selectedRange = false;
				}
				const deleted = !row.removed && entry?.kind === 'sessionReference' && chat.isLocalSessionDeleted?.(entry.value);
				const review = deleted || retryNeedsReview(row, source);
				blocked ||= review;
				const rowElement = dom.append(list, $('.studio-retry-source'));
				rowElement.classList.toggle('removed', !!row.removed);
				rowElement.classList.toggle('warning', review);
				const file = entry && fileSelectionTarget(entry);
				const pdf = entry && pdfSelectionTarget(entry);
				const content = dom.append(rowElement, $('.studio-retry-content'));
				const icon = pdf ? Codicon.filePdf : entry?.kind === 'image' ? Codicon.fileMedia
					: entry?.kind === 'paste' ? Codicon.clippy : entry?.kind === 'directory' ? Codicon.folder
						: entry?.kind === 'sessionReference' ? Codicon.comment : Codicon.file;
				dom.append(content, $('.studio-retry-icon', { 'aria-hidden': 'true' }, renderIcon(icon)));
				const body = dom.append(content, $('.studio-retry-detail'));
				const uri = entry && IChatRequestVariableEntry.toUri(entry);
				const label = uri?.scheme === Schemas.file ? labels.getUriLabel(uri, { relative: true }) : entry?.name ?? localize('studio.retry.missing', '原资料不可用');
				dom.append(body, $('.studio-retry-name', { title: label }, label));
				const stale = review && source && source.treatment !== 'omitted';
				const unchangedPages = original?.pdf && source?.pdf && !row.accepted && !row.removed;
				const detail = pdf && (stale || unchangedPages) ? [] : [rowChange(row, source)];
				if (deleted) {
					detail.push(localize('studio.retry.excerptDeleted', '来源已删除，请移除此片段'));
				} else if ((!entry || row.removed) && original) {
					if (original.line) { detail.push(localize('studio.retry.previousRange', '原第 {0}–{1} 行', original.line, original.endLine ?? original.line)); }
					if (original.pdf) { detail.push(formatStudioPdfRange(original.pdf.range)); }
					if (original.bytes !== undefined) { detail.push(localize('studio.retry.previousBytes', '{0} 字节', original.bytes)); }
					if (!row.removed) { detail.push(localize('studio.retry.unavailable', '请移除后重新添加')); }
				} else {
					if (file?.range) {
						const range = file.range;
						detail.push(localize('studio.retry.range', '第 {0} 行 {1} 列至第 {2} 行 {3} 列', range.startLineNumber, range.startColumn, range.endLineNumber, range.endColumn));
					}
					if (file && workingCopies.isDirty(file.uri)) { detail.push(localize('studio.retry.dirty', '含未保存编辑')); }
					if (stale && pdf) {
						const warning = source.disk === undefined ? localize('studio.retry.noPdfVersion', '无法核对文件版本，请改为仅路径或移除')
							: localize('studio.retry.stalePdf', '文件或读取结果已变化，请重新选择页码');
						if (count === 1) { pdfWarning = warning; }
						else { detail.push(warning); }
					} else if (stale) {
						detail.push(file?.range ? localize('studio.retry.staleRange', '版本变化，请重新选择范围') : localize('studio.retry.staleFile', '文件版本已变化'));
					}
					if (index >= 0) { detail.push(preview.rows[index].label); }
				}
				dom.append(body, $('.studio-retry-delta', {}, detail.join(' · ')));
				const controls = dom.append(rowElement, $('.studio-retry-actions'));
				if (!row.removed && pdf) {
					button(controls, 'range', localize('studio.retry.adjustPages', '选择页码'), () => void selectRange(row, pdf), actions).setAttribute('aria-label', localize('studio.retry.selectPdfPages', '选择页码 · {0}', label));
				} else if (!row.removed && file && entry) {
					if (stale && !file.range) {
						button(controls, 'refresh', localize('studio.retry.refresh', '采用当前版本'), () => {
							row.accepted = source;
							void check(false);
						}, actions);
					}
					button(controls, 'range', localize('studio.retry.rangeAction', '调整选区'), () => void selectRange(row, entry), actions);
				}
				const remove = row.removed ? localize('studio.retry.restore', '撤销移除') : localize('studio.retry.remove', '移除');
				button(controls, row.removed ? 'undo' : 'remove', remove, () => {
					if (row.original) { row.removed = !row.removed; }
					else { rows.splice(rows.indexOf(row), 1); }
					void check(false);
				}, actions).setAttribute('aria-label', remove + ' ' + label);
			}
			list.scrollTop = scroll;
			const warning = pdfWarning ?? (blocked ? localize('studio.retry.blocked', '请检查有变化的资料，移除或重新选择不可用项。')
				: changed ? localize('studio.retry.changed', '资料在确认时发生变化，请重新核对。') : undefined);
			if (warning) {
				dom.reset(status, renderIcon(Codicon.warning), $('span', {}, warning));
			} else {
				status.textContent = [preview.total, localize('studio.retry.note', '使用当前模型，重新核对自动资料。')].filter(Boolean).join(' · ');
			}
			status.classList.toggle('warning', !!warning);
			submit.disabled = blocked;
		};

		const check = async (send: boolean) => {
			if (checking || delegated || !current()) { return; }
			checking = true;
			// Disabling a focused button would blur the quick widget and cancel a
			// slower disk read. Keep focus inside the dialog while rows are replaced.
			status.focus({ preventScroll: true });
			add.disabled = submit.disabled = true;
			list.inert = true;
			status.textContent = localize('studio.retry.check', '正在核对本地资料…');
			try {
				const result = await inspect();
				if (!current()) { return; }
				// The exact reviewed set must still match just before appending the new
				// request. The agent also checks these stamps after its own file reads.
				const changed = send && (!snapshot || JSON.stringify(result.sources) !== JSON.stringify(snapshot.sources));
				snapshot = result;
				render(result, changed);
				if (!send || changed || submit.disabled) { return; }
				if (!available() || !eligibleRecord(request) || getPromptText(request.message).message !== message) {
					status.textContent = localize('studio.retry.notReady', '原提问或会话状态已变化，请稍后重新打开。');
					submit.disabled = true;
					return;
				}
				submit.disabled = true;
				const response = await chat.sendRequest(session, message, {
					studioRetry: { sourceRequestId: request.id, expected: result.sources }, attachedContext: result.entries,
					agentIdSilent: studioAgentId, noCommandDetection: true,
				});
				if (ChatSendResult.isSent(response)) { cancellation.cancel(); }
				else if (current()) {
					status.textContent = localize('studio.retry.rejected', '本次请求未发送，请检查会话状态后再试。');
					submit.disabled = false;
				}
			} catch {
				if (current()) {
					status.textContent = localize('studio.retry.failed', '无法核对资料，请重新打开。');
					submit.disabled = true;
				}
			} finally {
				checking = false;
				add.disabled = false;
				list.inert = false;
				if (current() && (dom.getActiveElement() === status || !panel.contains(dom.getActiveElement()))) { add.focus({ preventScroll: true }); }
			}
		};

		activeDrafts.add(request);
		try {
			const closed = new Promise<void>(resolve => {
				store.add(chat.onDidDisposeSession(event => {
					if (!current()) { return; }
					if (event.sessionResources.some(resource => resource.toString() === session.toString() && chat.isLocalSessionDeleted?.(resource))) {
						cancellation.cancel();
					} else if (event.sessionResources.some(resource => rows.some(row => !row.removed && row.entry?.kind === 'sessionReference'
						&& row.entry.value.toString() === resource.toString()) && chat.isLocalSessionDeleted?.(resource))) {
						submit.disabled = true;
						void check(false);
					}
				}));
				store.add(cancellation.token.onCancellationRequested(() => resolve()));
				store.add(picker.onDidHide(() => { if (!delegated) { cancellation.cancel(); } }));
				store.add(dom.addDisposableListener(panel, 'keydown', event => {
					if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); picker.hide(); }
					if (event.key === 'Tab') {
						const last = submit.disabled ? cancel : submit;
						if (event.shiftKey && event.target === question) { event.preventDefault(); last.focus(); }
						else if (!event.shiftKey && event.target === last) { event.preventDefault(); question.focus(); }
					}
				}));
			});
			show();
			void check(false);
			await closed;
		} finally {
			cancellation.dispose(true);
			picker.hide();
			store.dispose();
			activeDrafts.delete(request);
		}
	}
});
