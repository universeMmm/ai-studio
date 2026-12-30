/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { isAbsolute } from '../../../../base/common/path.js';
import type { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import type { DeleteApprovalRequest } from '../../../../platform/ai/browser/aiAgentService.js';
import { hasKey } from '../../../../base/common/types.js';
import type { RuleReview } from '../../../../platform/ai/browser/ruleChange.js';
import { ruleLabels, ruleVerbs } from '../../../../platform/ai/common/ruleRequest.js';
import { teamRequesterLabel } from '../../../../platform/ai/common/teamSubagents.js';
import type { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { type IChatWidget, IChatWidgetService } from '../../chat/browser/chat.js';
import './media/studioDeleteApproval.css';

const $ = dom.$;
const visibleCards = new WeakSet<IChatWidget>();

// Keep paths literal. Reveal line breaks and directional formatting instead of
// letting a file name rearrange the surrounding labels or obscure an extension.
function visiblePath(path: string): string {
	if (path.trim() === path && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(path)) { return path; }
	return JSON.stringify(path).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, character =>
		character.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}

/** Separate from the tool carousel: neither "allow all" nor a saved rule may
 * accept a deletion. The card authorizes only its own live request. */
export async function confirmStudioDelete(accessor: ServicesAccessor, approval: DeleteApprovalRequest, session: URI, chatRequestId: string, token: CancellationToken): Promise<boolean> {
	if (!isAbsolute(approval.path) || !isAbsolute(approval.root) || approval.path === approval.root
		|| !Number.isSafeInteger(approval.bytes) || approval.bytes < 0) { return false; }
	return confirmInline(accessor, approval, session, chatRequestId, token);
}

export function confirmStudioRule(accessor: ServicesAccessor, approval: RuleReview, session: URI, chatRequestId: string, token: CancellationToken): Promise<boolean> {
	return confirmInline(accessor, approval, session, chatRequestId, token);
}

async function confirmInline(accessor: ServicesAccessor, approval: DeleteApprovalRequest | RuleReview, session: URI, chatRequestId: string, token: CancellationToken): Promise<boolean> {
	const widget = accessor.get(IChatWidgetService).getWidgetBySessionResource(session);
	const view = widget?.viewModel;
	if (!widget || !view || visibleCards.has(widget) || view.sessionResource.toString() !== session.toString()) { return false; }

	const anchor = widget.inputPart.gettingStartedTipContainerElement;
	const current = () => !token.isCancellationRequested && widget.viewModel === view && anchor.isConnected
		&& view.model.lastRequest?.id === chatRequestId && !view.model.lastRequest.response?.isComplete;
	if (!current()) { return false; }

	const id = generateUuid();
	const card = $('.studio-delete-approval', { role: 'alertdialog', 'aria-labelledby': id, 'aria-describedby': id + '-details' });
	const heading = dom.append(card, $('.studio-delete-heading', { id }));
	const rule = hasKey(approval, { request: true });
	const details = dom.append(card, $('.studio-delete-details', { id: id + '-details' }));
	const fields = dom.append(details, $('dl'));
	if (rule) {
		const { request, before, after, legacy } = approval;
		card.classList.add('studio-rule-approval');
		if (after) { card.classList.add('studio-rule-save'); }
		dom.append(heading, renderIcon(after ? Codicon.note : Codicon.trash), $('strong', {}, ruleVerbs[request.action] + ruleLabels[request.scope] + '？'));
		if (before) { dom.append(fields, $('dt', {}, '原规则'), $('dd.studio-rule-before', {}, before)); }
		if (after) { dom.append(fields, $('dt', {}, '新规则'), $('dd.studio-rule-after', {}, after)); }
		dom.append(fields, $('dt', {}, '范围'), $('dd.studio-delete-path', { dir: 'ltr' }, visiblePath(approval.location)));
		if (legacy?.length) {
			dom.append(details, $('p', {}, '已有 ' + legacy.join('、') + ' 的规则会合并到 AGENT.md。旧文件保留，之后只读取新文件。'));
		}
		const range = { global: '全局', project: '此项目', session: '当前会话' }[request.scope];
		dom.append(details, $('p', {}, after ? '下一轮起，参与模型和子代理将共享这条规则。' : '下一轮起，' + range + '将不再使用这条规则。'));
	} else {
		dom.append(heading, renderIcon(Codicon.trash), $('strong', {}, localize('studio.delete.title', '允许删除这个文件吗？')));
		if (approval.teamRequester) {
			const { model, role } = approval.teamRequester;
			dom.append(fields, $('dt', {}, localize('studio.delete.requester', '请求方')),
				$('dd.studio-delete-requester', {}, teamRequesterLabel(approval.teamRequester), ' · ', $('bdi', {}, role), ' · ', $('bdi', {}, model)));
		}
		const path = visiblePath(approval.path);
		const root = visiblePath(approval.root);
		dom.append(fields,
			$('dt', {}, localize('studio.delete.target', '文件路径')), $('dd.studio-delete-path', { dir: 'ltr' }, path),
			$('dt', {}, localize('studio.delete.size', '文件大小')), $('dd.studio-delete-size', {}, localize('studio.delete.bytes', '{0} 字节', approval.bytes)),
			$('dt', {}, localize('studio.delete.root', '工作目录')), $('dd.studio-delete-root', { dir: 'ltr' }, root));
		if (path !== approval.path || root !== approval.root) {
			dom.append(details, $('p', {}, localize('studio.delete.escaped', '含控制字符或首尾空白的路径以 JSON 字符串显示。')));
		}
		dom.append(details, $('p', {}, localize('studio.delete.effect', '允许后会从磁盘删除此文件，授权仅限这一次。拒绝后会跳过这次删除，并告知助手。')));
	}
	const actions = dom.append(card, $('.studio-delete-actions'));
	const reject = dom.append(actions, $<HTMLButtonElement>('button.studio-delete-reject', { type: 'button', 'aria-keyshortcuts': 'Escape' }, rule ? '取消' : localize('studio.delete.reject', '拒绝')));
	const confirm = dom.append(actions, $<HTMLButtonElement>('button.studio-delete-confirm', { type: 'button' }, rule ? approval.after ? '保存规则' : '删除这条规则' : localize('studio.delete.once', '仅删除此文件')));
	const previous = dom.getActiveElement();
	const store = new DisposableStore();
	visibleCards.add(widget);
	try {
		const allowed = await new Promise<boolean>(resolve => {
			let settled = false;
			const finish = (allow: boolean) => {
				if (settled) { return; }
				settled = true;
				resolve(allow && current() && card.isConnected);
			};
			const cancel = () => finish(false);
			store.add(token.onCancellationRequested(cancel));
			store.add(widget.onDidHide(cancel));
			store.add(widget.onDidChangeViewModel(cancel));
			store.add(widget.inputEditor.onDidDispose(cancel));
			store.add(view.model.onDidChange(() => { if (!current()) { cancel(); } }));
			store.add(dom.addDisposableListener(reject, 'click', cancel));
			store.add(dom.addDisposableListener(confirm, 'click', event => { if (!rule || event.isTrusted) { finish(true); } }));
			store.add(dom.addDisposableListener(card, 'keydown', event => {
				event.stopPropagation();
				if (event.key === 'Escape') { event.preventDefault(); cancel(); }
				if (event.repeat && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); }
			}));
			anchor.after(card);
			reject.focus({ preventScroll: true });
		});
		return allowed && current();
	} finally {
		const restore = card.contains(dom.getActiveElement());
		store.dispose();
		card.remove();
		visibleCards.delete(widget);
		if (restore && widget.viewModel === view && widget.domNode.isConnected) {
			if (dom.isHTMLElement(previous) && previous.isConnected && previous.offsetParent) { previous.focus({ preventScroll: true }); }
			else { widget.focusInput(); }
		}
	}
}
