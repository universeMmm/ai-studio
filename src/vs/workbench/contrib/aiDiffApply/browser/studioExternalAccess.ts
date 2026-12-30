/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { DeferredPromise, disposableTimeout } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { safeIntl } from '../../../../base/common/date.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename } from '../../../../base/common/path.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import type { ExternalFileTarget } from '../../../../platform/ai/common/externalFileAccess.js';

const $ = dom.$;
const expiry = safeIntl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const titles: Record<ExternalFileTarget['tool'], string> = {
	read_file: localize('studio.external.read', '读取工作区外的文件？'),
	edit_file: localize('studio.external.edit', '修改工作区外的文件？'),
	write_file: localize('studio.external.write', '改写工作区外的文件？'),
	undo: localize('studio.external.undo', '撤销工作区外的修改？'),
};

/** A single live decision in the task inspector. There is no saved or default grant. */
export async function showExternalAccess(anchor: HTMLElement, target: ExternalFileTarget, sessionTitle: string, expiresAt: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted || expiresAt <= Date.now() || !anchor.isConnected || !titles[target.tool]
		|| target.path.trim() !== target.path || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(target.path)) { return false; }

	const id = generateUuid();
	const card = $('section.studio-external-access', {
		role: 'alertdialog', 'aria-labelledby': id, 'aria-describedby': id + '-details'
	});
	const header = dom.append(card, $('header'));
	dom.append(header, renderIcon(Codicon.shield), $('h3', { id }, titles[target.tool]));
	const revokeLabel = localize('studio.external.revoke', '撤销请求');
	const revoke = dom.append(header, $<HTMLButtonElement>('button.studio-external-revoke', { type: 'button', 'aria-label': revokeLabel, title: revokeLabel }));
	dom.append(revoke, renderIcon(Codicon.discard));

	const details = dom.append(card, $('.studio-external-details', { id: id + '-details' }));
	const file = dom.append(details, $('.studio-external-file'));
	dom.append(file, $('bdi', { dir: 'ltr' }, basename(target.path)), $('div.studio-external-access-path', { dir: 'ltr' }, target.path));
	const scope = dom.append(details, $('dl'));
	dom.append(scope,
		$('dt', {}, localize('studio.external.chat', '本会话')), $('dd.studio-external-session', { dir: 'auto', title: sessionTitle }, sessionTitle || localize('studio.external.untitled', '新会话')),
		$('dt', {}, localize('studio.external.tool', '发起工具')), $('dd', {}, target.tool),
		$('dt', {}, localize('studio.external.expires', '有效至')), $('dd', {}, expiry.value.format(expiresAt)));
	dom.append(details, $('p', {}, target.tool === 'read_file'
		? localize('studio.external.share', '仅限本次读取此文件。读取的原文将发送给当前模型。')
		: localize('studio.external.preview', '仅限本次修改此文件。先在本机预览差异，确认后才会写入。')));
	const actions = dom.append(card, $('footer'));
	const deny = dom.append(actions, $<HTMLButtonElement>('button.studio-external-deny', { type: 'button', 'aria-keyshortcuts': 'Escape' }, localize('studio.external.deny', '拒绝')));
	const allow = dom.append(actions, $<HTMLButtonElement>('button.studio-external-allow', { type: 'button' }, localize('studio.external.allow', '仅允许一次')));

	const owner = dom.getWindow(anchor);
	const previous = dom.getActiveElement();
	const store = new DisposableStore();
	const result = new DeferredPromise<boolean>();
	const finish = (approved: boolean) => {
		if (result.isSettled) { return; }
		void result.complete(approved && !signal.aborted && expiresAt > Date.now() && card.isConnected
			&& allow.getClientRects().length > 0 && card.ownerDocument.hasFocus());
	};
	const cancel = () => finish(false);
	try {
		store.add(dom.addDisposableListener(signal, 'abort', cancel, { once: true }));
		store.add(dom.addDisposableListener(owner, 'pagehide', cancel));
		store.add(dom.addDisposableListener(owner, 'blur', cancel));
		store.add(dom.addDisposableListener(owner, 'keydown', e => {
			if (e.key === 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				cancel();
			} else if (e.repeat && (e.key === 'Enter' || e.key === ' ') && card.contains(card.ownerDocument.activeElement)) {
				e.preventDefault();
			}
		}, true));
		store.add(dom.addDisposableListener(revoke, 'click', cancel));
		store.add(dom.addDisposableListener(deny, 'click', cancel));
		store.add(dom.addDisposableListener(allow, 'click', e => finish(e.isTrusted)));
		store.add(disposableTimeout(cancel, expiresAt - Date.now()));
		anchor.before(card);
		deny.focus({ preventScroll: true });
		return await result.p;
	} finally {
		store.dispose();
		const restore = card.contains(card.ownerDocument.activeElement);
		card.remove();
		if (restore && dom.isHTMLElement(previous) && previous.isConnected) { previous.focus({ preventScroll: true }); }
	}
}
