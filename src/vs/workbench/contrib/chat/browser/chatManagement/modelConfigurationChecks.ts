/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/modelConfigurationChecks.css';
import * as DOM from '../../../../../base/browser/dom.js';
import { renderIcon } from '../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { defaultGenerator } from '../../../../../base/common/idGenerator.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { type ModelCapability, ModelProbeError } from '../../../../../platform/ai/common/modelCapabilityProbe.js';
import { ModelDiscoveryError } from '../../../../../platform/ai/common/modelDiscovery.js';

const labels = {
	models: localize('studio.model.checkModels', '模型列表'),
	chat: localize('studio.model.checkChat', '对话'),
	tools: localize('studio.model.checkTools', '工具调用'),
	embeddings: localize('studio.model.checkEmbeddings', '向量'),
};
const states = {
	unverified: localize('studio.model.unverified', '未验证'),
	pending: localize('studio.model.pending', '验证中…'),
	verified: localize('studio.model.verified', '已验证'),
	failed: localize('studio.model.failed', '验证失败'),
	cancelled: localize('studio.model.checkCancelled', '已取消'),
	unsupported: localize('studio.model.unsupported', '接口不支持'),
};

type Check = keyof typeof labels;
interface CheckDraft {
	readonly apiType: string;
	readonly endpoint: string;
	readonly modelId: string;
	readonly keyless: boolean;
}

function targetLabel(key: Check, draft: CheckDraft): string {
	const service = draft.apiType === 'anthropic' ? 'Anthropic' : 'OpenAI';
	const model = key === 'models' ? '' : key === 'embeddings' ? 'text-embedding-3-small' : draft.modelId.trim();
	// Paths, user info and query strings can contain credentials. Don't retain
	// the draft or derive display values from a provider's raw error message.
	try {
		const url = new URL(draft.endpoint);
		if (url.protocol === 'http:' || url.protocol === 'https:') { return [service, url.origin, model].filter(Boolean).join(' · '); }
	} catch { /* An incomplete form still needs an actionable validation message. */ }
	return service;
}

/** Each result belongs only to the current form values, never to the active model. */
export class ModelConfigurationChecks extends Disposable {
	private readonly buttons = new Map<Check, HTMLButtonElement>();
	private readonly results = new Map<Check, HTMLElement>();
	private readonly targets = new Map<Check, { label: string; keyless: boolean }>();
	private readonly message: HTMLElement;
	private pending: { capability: ModelCapability; request: AbortController } | undefined;

	constructor(parent: HTMLElement,
		onFetchModels: () => void,
		private readonly probe: (capability: ModelCapability, signal: AbortSignal) => Promise<void>,
		private readonly getDraft: () => CheckDraft,
	) {
		super();
		const section = DOM.append(parent, DOM.$('.model-configuration-form-section'));
		DOM.append(section, DOM.$('.model-configuration-form-section-title')).textContent = localize('studio.model.checks', '验证连接');
		const row = DOM.append(section, DOM.$('.model-configuration-checks'));
		for (const key of ['models', 'chat', 'tools', 'embeddings'] as const) {
			const button = DOM.append(row, DOM.$<HTMLButtonElement>('button.model-configuration-check', { type: 'button' }));
			button.onclick = key === 'models' ? onFetchModels : () => this.run(key);
			this.buttons.set(key, button);
		}
		DOM.append(section, DOM.$('.model-configuration-check-hint')).textContent = localize('studio.model.checkHint', '获取列表只检查服务是否可达。「对话」会发出一次真实推理请求，可能计费，再次点击可取消。验证只发送示例数据，不读取项目、执行工具或切换模型。');
		this.message = DOM.append(section, DOM.$('.model-configuration-check-message', { role: 'status', 'aria-live': 'polite' }));
		this.setListStatus('unverified');
	}

	setListStatus(state: keyof typeof states, error?: unknown): void {
		this.render('models', state, error);
	}

	resetModel(apiType: string): void {
		this.pending?.request.abort();
		this.pending = undefined;
		this.render('chat', 'unverified');
		this.render('tools', 'unverified');
		this.render('embeddings', apiType === 'anthropic' ? 'unsupported' : 'unverified');
	}

	private render(key: Check, state: keyof typeof states, error?: unknown): void {
		const button = this.buttons.get(key)!;
		button.disabled = state === 'unsupported';
		button.setAttribute('aria-label', state === 'pending'
			? localize('studio.model.cancelCheck', '取消验证{0}', labels[key])
			: localize('studio.model.runCheck', '验证{0}，{1}', labels[key], states[state]));
		button.dataset.state = state;
		const icon = state === 'verified' ? Codicon.pass : state === 'failed' ? Codicon.warning
			: state === 'pending' ? Codicon.debugStop : state === 'unsupported' ? Codicon.circleSlash : Codicon.play;
		const action = renderIcon(icon);
		action.setAttribute('aria-hidden', 'true');
		DOM.reset(button, DOM.$('span', {}, labels[key]), action, DOM.$('span', {}, states[state]));
		this.results.get(key)?.remove();
		this.results.delete(key);
		button.removeAttribute('aria-describedby');
		if (state === 'pending') {
			const draft = this.getDraft();
			this.targets.set(key, { label: targetLabel(key, draft), keyless: draft.keyless });
			return;
		}
		const target = this.targets.get(key);
		this.targets.delete(key);
		if (!target || state === 'unverified' || state === 'unsupported') { return; }

		const now = new Date();
		const result = DOM.append(this.message, DOM.$('.model-configuration-check-result', { id: defaultGenerator.nextId() }));
		this.results.set(key, result);
		button.setAttribute('aria-describedby', result.id);
		result.dataset.capability = key;
		result.dataset.state = state;
		DOM.append(result, DOM.$('span.check-name', {}, labels[key]));
		DOM.append(result, DOM.$('span.check-target', {}, target.label));
		DOM.append(result, DOM.$('time', { datetime: now.toISOString() }, now.toLocaleTimeString()));
		const detail = DOM.append(result, DOM.$('span.check-detail'));
		if (state === 'verified') {
			const access = target.keyless ? localize('studio.model.keylessCheck', '本机免密') : localize('studio.model.authorizedCheck', '携带密钥的请求已获准');
			detail.textContent = key === 'models' ? localize('studio.model.listPassed', '列表接口可达，{0}。', access)
				: localize('studio.model.checkPassed', '{0}验证通过，{1}。', labels[key], access);
		} else if (state === 'cancelled') {
			detail.textContent = states.cancelled;
		} else if (error instanceof ModelDiscoveryError || error instanceof ModelProbeError) {
			result.dataset.failure = error.kind;
			detail.textContent = error.message;
		} else {
			detail.textContent = localize('studio.model.checkInput', '请核对服务地址、模型 ID 和密钥后重试。');
		}
	}

	private async run(capability: ModelCapability): Promise<void> {
		if (this.pending) {
			const previous = this.pending;
			this.pending = undefined;
			previous.request.abort();
			this.render(previous.capability, 'cancelled');
			if (previous.capability === capability) { return; }
		}
		const request = new AbortController();
		this.pending = { capability, request };
		this.render(capability, 'pending');
		try {
			await this.probe(capability, request.signal);
			if (request.signal.aborted) { return; }
			this.render(capability, 'verified');
		} catch (error) {
			if (request.signal.aborted) { return; }
			this.render(capability, 'failed', error);
		} finally {
			if (this.pending?.request === request) { this.pending = undefined; }
		}
	}

	override dispose(): void {
		this.pending?.request.abort();
		super.dispose();
	}
}
