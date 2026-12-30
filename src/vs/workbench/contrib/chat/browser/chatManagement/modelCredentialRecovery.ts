/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../../base/browser/dom.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import type { AICredentialMigrationState, IAIKeychainService } from '../../../../../platform/ai/browser/credentialService.js';
import { getAICredentialTarget } from '../../../../../platform/ai/common/aiSecurityConfiguration.js';

const $ = dom.$;

function explanation(reason: AICredentialMigrationState['reason']): string {
	switch (reason) {
		case 'unknownTarget': return localize('studio.key.unknown', '无法确认旧密钥对应的服务。请核对下方服务地址，重新输入该服务的密钥。');
		case 'conflict': return localize('studio.key.conflict', '已有凭据与旧配置不一致。请核对地址并重新输入该服务的密钥，已有凭据不会被覆盖。');
		case 'storageUnavailable': return localize('studio.key.unavailable', '本机安全存储不可用。请解锁系统密钥库，再输入密钥并重试。');
		case 'verificationFailed': return localize('studio.key.verification', '无法读回已保存的密钥。请检查系统密钥库，再输入密钥并重试。');
		case 'cleanupFailed': return localize('studio.key.cleanup', '密钥已保存，但旧配置未能清理。请检查用户设置是否可写，再输入密钥并重试。');
	}
}

/** Uses only the new password field. The legacy secret never reaches the form. */
export class ModelCredentialRecovery extends Disposable {
	private readonly panel = $('section.studio-key-recovery');
	private readonly reason = dom.append(this.panel, $('p.studio-key-reason'));
	private readonly previous = dom.append(this.panel, $('p.studio-key-previous'));
	private readonly label = dom.append(this.panel, $('label'));
	private readonly confirm = dom.append(this.label, $<HTMLInputElement>('input.studio-key-confirm', { type: 'checkbox' }));
	private readonly destination = dom.append(this.label, $('span'));
	private readonly retry = dom.append(this.panel, $<HTMLButtonElement>('button.studio-key-retry', { type: 'button' },
		localize('studio.key.retry', '重试并清理旧密钥')));
	private readonly status = dom.append(this.panel, $('p.studio-key-status', { role: 'status', tabindex: -1 }));
	private busy = false;
	private revision = 0;

	constructor(
		parent: HTMLElement,
		private readonly service: IAIKeychainService,
		private readonly key: HTMLInputElement,
		private readonly endpoint: HTMLInputElement,
		private readonly protocol: HTMLInputElement,
		private readonly resetChecks: () => void,
	) {
		super();
		dom.append(parent, this.panel);
		this.panel.prepend($('strong', undefined, localize('studio.key.recover', '旧密钥需要重新确认')));
		this._register(service.onDidChangeMigrationState(() => {
			if (!this.busy) { this.reset(); }
		}));
		this._register(dom.addDisposableListener(this.confirm, 'change', () => this.render()));
		this._register(dom.addDisposableListener(this.retry, 'click', () => this.performRetry()));
		this.reset();
	}

	private target() {
		if (this.key.disabled || !this.endpoint.value.trim()) { return undefined; }
		try { return getAICredentialTarget(this.protocol.value, this.endpoint.value.trim()); }
		catch { return undefined; }
	}

	reset(): void {
		this.revision++;
		this.confirm.checked = false;
		this.status.textContent = '';
		this.render();
	}

	private render(): void {
		const pending = this.service.migrationState;
		this.panel.hidden = !pending;
		if (!pending) { return; }
		this.reason.textContent = explanation(pending.reason);
		this.previous.hidden = !pending.target;
		this.previous.textContent = pending.target ? localize('studio.key.previous', '旧配置服务地址为 {0}', pending.target.origin) : '';
		const target = this.target();
		this.destination.textContent = target
			? localize('studio.key.confirm', '确认将新输入的密钥保存到 {0} 的本机凭据，并清理旧设置', target.origin)
			: localize('studio.key.needsEndpoint', '请填写有效的服务地址，并使用密钥验证。');
		this.confirm.disabled = this.busy || !target;
		this.retry.disabled = this.confirm.disabled || !this.confirm.checked || !this.key.value.trim();
	}

	private async performRetry(): Promise<void> {
		const target = this.target();
		if (this.busy || !this.confirm.checked || !target || !this.key.value.trim() || !this.service.migrationState) { return; }
		const revision = this.revision;
		this.busy = true;
		this.render();
		this.status.textContent = localize('studio.key.saving', '正在核对本机存储…');
		let ok = false;
		try { ok = await this.service.retryMigration(this.key.value.trim(), target); }
		catch { /* Never surface backend errors or credential data. */ }
		this.busy = false;
		if (this._store.isDisposed) { return; }
		if (revision !== this.revision) { this.reset(); return; }
		this.confirm.checked = false;
		if (ok) {
			this.key.value = '';
			this.resetChecks();
			this.status.textContent = localize('studio.key.recovered', '已安全保存并移除旧配置中的明文密钥。');
			dom.reset(this.panel, this.status);
		} else {
			this.render();
			this.status.textContent = localize('studio.key.retryFailed', '未完成恢复，请核对上方提示后重试。');
		}
		this.status.focus();
	}
}
