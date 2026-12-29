/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as DOM from '../../../../../base/browser/dom.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { defaultGenerator } from '../../../../../base/common/idGenerator.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { effectiveStudioLLMCapabilities, IStudioLLMProviderService, StudioLLMEntry, StudioLLMModel } from '../../../../../platform/ai/common/llmProvider.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { ModelConfigurationPicker, ModelConfigurationPickerItem } from './modelConfigurationPicker.js';

const $ = DOM.$;
const capabilities = {
	tools: localize('studio.extModel.tools', '工具调用'),
	vision: localize('studio.extModel.vision', '图片输入'),
	completion: localize('studio.extModel.completion', '代码补全'),
	embeddings: localize('studio.extModel.embeddings', '向量'),
};
const chatStates = {
	unverified: { label: localize('studio.extModel.probe', '测试对话'), message: '' },
	pending: { label: localize('studio.extModel.cancel', '取消测试'), message: localize('studio.extModel.testing', '正在测试对话…') },
	verified: { label: localize('studio.extModel.verified', '重新测试对话'), message: localize('studio.extModel.passed', '对话已验证，已收到所选模型的回复。') },
	cancelled: { label: localize('studio.extModel.probe', '测试对话'), message: localize('studio.extModel.cancelled', '已取消测试。') },
	failed: { label: localize('studio.extModel.retry', '重试对话'), message: localize('studio.extModel.probeFailed', '未收到有效回复，请检查扩展的登录状态和服务配置后重试。') },
};

/** Extension credentials never enter this form. A provider change invalidates both in-flight and completed checks. */
export class ExtensionModelConfiguration extends Disposable {
	private readonly provider: ModelConfigurationPicker;
	private readonly models: ModelConfigurationPicker;
	private readonly probeStatus = $('.model-configuration-check-message', { role: 'status', id: defaultGenerator.nextId() });
	private readonly fetch = $<HTMLButtonElement>('button.model-configuration-fetch-models', { type: 'button' });
	private readonly status = $('.model-configuration-model-list-status.model-configuration-extension-status', { role: 'status', id: defaultGenerator.nextId() });
	private readonly name = $<HTMLInputElement>('input', { type: 'text', id: defaultGenerator.nextId() });
	private readonly features = $('.model-configuration-form-section');
	private readonly summary = $('.model-configuration-form-section-title');
	private readonly declared = $('.model-configuration-checks');
	private readonly chat = $<HTMLButtonElement>('button.model-configuration-check', { type: 'button', 'data-capability': 'chat' });
	private readonly save = $<HTMLButtonElement>('button.model-configuration-save-btn', { type: 'button' });
	private entry: StudioLLMEntry | undefined;
	private catalog: readonly StudioLLMModel[] | undefined;
	private key: string;
	private modelId: string;
	private customName: boolean;
	private request: { kind: 'models' | 'chat'; controller: AbortController } | undefined;
	private chatState: keyof typeof chatStates = 'unverified';
	private saving = false;

	constructor(
		body: HTMLElement,
		initial: { key: string; modelId: string; name: string },
		onSave: (entry: StudioLLMEntry, model: StudioLLMModel, name: string) => Promise<void>,
		@IStudioLLMProviderService private readonly providers: IStudioLLMProviderService,
		@IInstantiationService instantiation: IInstantiationService,
	) {
		super();
		this.key = initial.key;
		this.modelId = initial.modelId;
		this.customName = !!initial.name;
		body.classList.add('model-configuration-extension');
		const section = DOM.append(body, $('.model-configuration-form-section'));
		const field = (label: string, id: string) => {
			const element = DOM.append(section, $('.model-configuration-form-field'));
			DOM.append(element, $('label', { for: id }, label));
			return element;
		};
		const providerId = defaultGenerator.nextId();
		const providerField = field(localize('studio.extModel.provider', '扩展提供方'), providerId);
		this.provider = this._register(instantiation.createInstance(ModelConfigurationPicker, providerField, providerId, {
			triggerClassName: 'model-configuration-extension-provider',
			menuClassName: 'model-configuration-provider-menu',
			menuItemClassName: 'studio-provider-menu-item',
			menuLabel: localize('studio.extModel.chooseProvider', '选择扩展提供方'),
			onChange: key => { this.key = key; this.modelId = ''; this.refresh(); },
			onTab: back => {
				if (back) { this.provider.button.focus(); }
				else { (this.models.button.disabled ? this.fetch : this.models.button).focus(); }
			},
			filterThreshold: 8,
		}));
		DOM.append(providerField, $('.model-configuration-check-hint', {}, localize('studio.extModel.access', '凭据由扩展管理。请在对应扩展中登录或配置密钥。')));
		const modelId = defaultGenerator.nextId();
		const modelField = field(localize('studio.extModel.model', '模型'), modelId);
		const row = DOM.append(modelField, $('.model-configuration-model-id-row'));
		this.models = this._register(instantiation.createInstance(ModelConfigurationPicker, row, modelId, {
			triggerClassName: 'model-configuration-model-id-trigger',
			menuClassName: 'model-configuration-model-id-menu',
			menuItemClassName: 'studio-model-id-menu-item',
			menuLabel: localize('studio.extModel.chooseModel', '选择扩展模型'),
			onChange: id => { this.reset(); this.modelId = id; this.render(); },
			onTab: back => (back ? this.provider.button : this.fetch).focus(),
			filterThreshold: 8,
		}));
		DOM.append(row, this.fetch);
		this.fetch.onclick = () => this.run('models');
		DOM.append(modelField, this.status);
		this.models.button.setAttribute('aria-describedby', this.status.id);
		this.fetch.setAttribute('aria-describedby', this.status.id);
		DOM.append(field(localize('studio.extModel.name', '配置名称'), this.name.id), this.name);
		this.name.value = initial.name;
		this.name.placeholder = localize('studio.extModel.placeholder', '选择模型后自动填写');
		this.name.oninput = () => { this.customName = true; };

		DOM.append(body, this.features);
		DOM.append(this.features, this.summary);
		DOM.append(this.features, this.declared);
		this.chat.onclick = () => this.run('chat');
		this.chat.setAttribute('aria-describedby', this.probeStatus.id);
		DOM.append(this.features, $('.model-configuration-check-hint', {}, localize('studio.extModel.hint', '以上能力由扩展声明。测试对话会发送示例消息，可能计费。')));
		DOM.append(this.features, this.probeStatus);
		const actions = DOM.append(body, $('.model-configuration-form-actions'));
		DOM.append(actions, this.chat);
		DOM.append(actions, this.save);
		this.save.textContent = initial.name ? localize('studio.extModel.save', '保存并使用') : localize('studio.extModel.add', '添加并使用');
		this.save.onclick = async () => {
			const model = this.selected();
			if (!this.entry || !model || this.saving || this.request || !this.isCurrent(this.entry, model)) { return; }
			this.saving = true;
			this.render();
			try { await onSave(this.entry, model, this.name.value.trim()); }
			finally {
				this.saving = false;
				if (!this._store.isDisposed) { this.render(); }
			}
		};
		this.refresh();
	}

	get providerButton(): HTMLButtonElement { return this.provider.button; }

	isCurrent(entry: StudioLLMEntry, model: StudioLLMModel): boolean {
		return !this._store.isDisposed && this.providers.get(this.key) === entry && this.selected() === model && !!entry.models?.includes(model);
	}

	private selected(): StudioLLMModel | undefined {
		return this.catalog?.find(item => item.id === this.modelId);
	}

	refresh(): void {
		const entry = this.providers.get(this.key);
		const items: ModelConfigurationPickerItem[] = this.providers.list().map(p => ({ id: p.key, label: p.label + ' · ' + p.key, icon: Codicon.extensions }));
		if (!entry) {
			items.unshift({ id: this.key, label: this.key || localize('studio.extModel.placeholderProvider', '选择扩展提供方') });
		}
		this.provider.setOptions(items, this.key);
		// Discover publishes the new catalog before resolving its promise.
		if (entry !== this.entry || (this.catalog !== entry?.models && this.request?.kind !== 'models')) { this.reset(); }
		this.entry = entry;
		this.catalog = entry?.models;
		this.render();
	}

	private render(message?: string, failed = false): void {
		const loading = this.request?.kind === 'models';
		const catalog = this.catalog;
		if (!this.modelId && catalog?.length === 1) { this.modelId = catalog[0].id; }
		const model = this.selected();
		const entry = this.entry;
		const items = (catalog ?? []).map(item => ({ id: item.id, label: item.name === item.id ? item.id : item.name + ' (' + item.id + ')' }));
		if (!model) { items.unshift({ id: this.modelId, label: this.modelId || localize('studio.extModel.chooseModel', '选择扩展模型') }); }
		this.models.setOptions(items, this.modelId);
		this.models.button.disabled = this.saving || loading || !catalog?.length;
		this.provider.button.disabled = this.saving || !this.providers.list().length;
		this.provider.button.title = this.key;
		this.fetch.disabled = this.saving || !entry || this.request?.kind === 'chat';
		this.fetch.textContent = loading ? localize('studio.extModel.cancelList', '取消获取')
			: catalog ? localize('studio.extModel.refresh', '刷新列表') : localize('studio.extModel.load', '获取模型列表');
		this.name.disabled = this.saving;
		if (!this.customName) { this.name.value = model ? model.name + ' · ' + this.key : ''; }
		this.save.disabled = this.saving || !!this.request || !model;
		this.status.classList.toggle('error', failed);
		this.status.textContent = message ?? this.describe();
		this.probeStatus.dataset.state = this.chatState;
		this.probeStatus.textContent = chatStates[this.chatState].message;
		this.features.hidden = this.chat.hidden = !entry || !model;
		this.chat.disabled = this.saving || loading || !entry || !model;
		this.chat.dataset.state = this.chatState;
		this.chat.textContent = chatStates[this.chatState].label;
		if (!entry || !model) { return; }
		const effective = effectiveStudioLLMCapabilities(entry, model);
		this.summary.textContent = effective.tools ? localize('studio.extModel.features', '模型能力')
			: Object.values(effective).some(Boolean) ? localize('studio.extModel.noTools', '不支持工具调用')
				: localize('studio.extModel.chatOnly', '仅支持聊天，不支持工具调用');
		DOM.clearNode(this.declared);
		for (const key of Object.keys(capabilities) as (keyof typeof capabilities)[]) {
			const feature = DOM.append(this.declared, $('div.model-configuration-check'));
			feature.dataset.capability = key;
			feature.dataset.state = effective[key] ? 'supported' : 'unsupported';
			DOM.append(feature, $('span', {}, capabilities[key]));
			DOM.append(feature, $('span', {}, effective[key] ? localize('studio.extModel.available', '支持') : localize('studio.extModel.unavailable', '不支持')));
		}
	}

	private describe(): string {
		if (!this.entry) {
			return this.key ? localize('studio.extModel.offline', '提供方不可用。请启用对应扩展，再获取模型列表。')
				: this.providers.list().length ? '' : localize('studio.extModel.none', '没有可用的模型扩展。');
		}
		if (!this.catalog) { return localize('studio.extModel.wait', '获取列表后可选择并测试模型。'); }
		if (this.modelId && !this.selected()) { return localize('studio.extModel.missing', '此模型不可用，请刷新列表或重新选择。'); }
		return this.catalog.length ? localize('studio.extModel.loaded', '已获取 {0} 个模型', this.catalog.length)
			: localize('studio.extModel.empty', '提供方未返回可用模型。');
	}

	private async run(kind: 'models' | 'chat'): Promise<void> {
		const entry = this.entry;
		if (!entry || this.saving || this.providers.get(this.key) !== entry) { return; }
		if (this.request) {
			this.reset();
			if (kind === 'chat') { this.chatState = 'cancelled'; }
			this.render(kind === 'chat' ? undefined : localize('studio.extModel.cancelledRequest', '已取消请求。'));
			return;
		}
		const chat = kind === 'chat';
		const controller = new AbortController();
		this.request = { kind, controller };
		this.chatState = chat ? 'pending' : 'unverified';
		this.render(chat ? undefined : localize('studio.extModel.loading', '正在获取可用模型…'));
		let failed = false;
		try {
			if (chat) { await this.providers.probe(entry, this.modelId, controller.signal); }
			else { await this.providers.discover(entry, controller.signal); }
		} catch { failed = true; }
		if (controller.signal.aborted || this.providers.get(this.key) !== entry) { return; }
		this.request = undefined;
		if (chat) { this.chatState = failed ? 'failed' : 'verified'; }
		this.render(!chat && failed ? localize('studio.extModel.error', '获取列表失败，请检查扩展的登录状态和服务配置后重试。') : undefined, !chat && failed);
	}

	private reset(): void {
		this.request?.controller.abort();
		this.request = undefined;
		this.chatState = 'unverified';
	}

	close(): void {
		this.provider.close();
		this.models.close();
	}

	override dispose(): void {
		this.reset();
		super.dispose();
	}
}
