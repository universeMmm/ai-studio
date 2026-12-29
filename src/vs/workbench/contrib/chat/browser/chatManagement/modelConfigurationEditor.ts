/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/modelConfigurationEditor.css';
import * as DOM from '../../../../../base/browser/dom.js';
import { clearNode, Dimension } from '../../../../../base/browser/dom.js';
import { asCSSUrl } from '../../../../../base/browser/cssValue.js';
import { renderIcon } from '../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { IEditorOptions } from '../../../../../platform/editor/common/editor.js';
import { EditorPane } from '../../../../browser/parts/editor/editorPane.js';
import { IEditorOpenContext } from '../../../../common/editor.js';
import { IEditorGroup } from '../../../../services/editor/common/editorGroupsService.js';
import { ILanguageModelsConfigurationService, ILanguageModelsProviderGroup } from '../../common/languageModelsConfiguration.js';
import { AI_STUDIO_VENDOR_ID } from '../../common/languageModels.js';
import { defaultGenerator } from '../../../../../base/common/idGenerator.js';
import { FileAccess } from '../../../../../base/common/network.js';
import { MutableDisposable } from '../../../../../base/common/lifecycle.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { ModelConfigurationEditorInput } from './modelConfigurationEditorInput.js';
import { ModelProviderPicker } from './modelProviderPicker.js';
import { ModelConfigurationPicker, ModelConfigurationPickerItem } from './modelConfigurationPicker.js';
import { ModelConfigurationChecks } from './modelConfigurationChecks.js';
import { ExtensionModelConfiguration } from './extensionModelConfiguration.js';
import { ModelCredentialRecovery } from './modelCredentialRecovery.js';
import { localize } from '../../../../../nls.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IAIKeychainService } from '../../../../../platform/ai/browser/credentialService.js';
import { effectiveStudioLLMCapabilities, IStudioLLMProviderService, isStudioLLMKey, StudioLLMEntry, StudioLLMModel } from '../../../../../platform/ai/common/llmProvider.js';
import { clearRemovedAIModel, selectAIModel } from '../../../../../platform/ai/common/modelSelection.js';
import { AIKeylessEndpoint, getAICredentialTarget, getApprovedKeylessEndpoint, getLocalModelEndpoint, getModelRequestKey } from '../../../../../platform/ai/common/aiSecurityConfiguration.js';
import { discoverModels, ModelDiscoveryError } from '../../../../../platform/ai/common/modelDiscovery.js';
import { isModelContextWindow } from '../../../../../platform/ai/common/contextCompaction.js';
import { probeModelCapability } from '../../../../../platform/ai/common/modelCapabilityProbe.js';
import { BUILTIN_PROVIDERS, findConfiguredProvider, findProviderByKey, ProviderDefinition } from './providerDefinitions.js';

const $ = DOM.$;

interface ModelConfigFormData {
	name: string;
	modelId: string;
	endpoint: string;
	apiType: string;
	contextWindowTokens?: number;
	connection: { type: 'builtin'; apiKey: string; providerKey: string; keylessEndpoint?: AIKeylessEndpoint }
		| { type: 'extension'; entry: StudioLLMEntry; model: StudioLLMModel };
}

type ModelField = 'name' | 'endpoint' | 'apiKey' | 'modelId';

export const MODEL_CONFIGURATION_EDITOR_ID = 'workbench.editor.modelConfiguration';

export class ModelConfigurationEditor extends EditorPane {

	static readonly ID: string = MODEL_CONFIGURATION_EDITOR_ID;

	private dimension: Dimension | undefined;
	private container: HTMLElement | undefined;

	private listContainer: HTMLElement | undefined;
	private listItems: HTMLElement | undefined;
	private formContainer: HTMLElement | undefined;
	private formRevision = 0;
	private nameInput: HTMLInputElement | undefined;
	private sourceSwitch: HTMLElement | undefined;
	private readonly extensionForm = this._register(new MutableDisposable<ExtensionModelConfiguration>());

	private groups: readonly ILanguageModelsProviderGroup[] = [];
	private selectedGroup: ILanguageModelsProviderGroup | undefined;
	private modelListRequest: AbortController | undefined;
	private readonly checks = this._register(new MutableDisposable<ModelConfigurationChecks>());
	private readonly recovery = this._register(new MutableDisposable<ModelCredentialRecovery>());
	private readonly providerPicker = this._register(new MutableDisposable<ModelProviderPicker>());
	private readonly modelIdPicker = this._register(new MutableDisposable<ModelConfigurationPicker>());

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@ILanguageModelsConfigurationService private readonly languageModelsConfigurationService: ILanguageModelsConfigurationService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@INotificationService private readonly notificationService: INotificationService,
		@IAIKeychainService private readonly keychainService: IAIKeychainService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@IStudioLLMProviderService private readonly providers: IStudioLLMProviderService,
	) {
		super(ModelConfigurationEditor.ID, group, telemetryService, themeService, storageService);
		this._register(providers.onDidChange(() => {
			if (!this.input) { return; }
			if (this.sourceSwitch) { this.sourceSwitch.hidden = !this.extensionForm.value && !providers.list().length; }
			this.extensionForm.value?.refresh();
			if (this.groups.some(group => group.settings?.[group.name]?.['apiType'] === 'extension')) { this.renderModelList(); }
		}));
	}

	protected override createEditor(parent: HTMLElement): void {
		this.container = DOM.append(parent, $('.model-configuration-editor'));

		// Left panel: model list
		this.listContainer = DOM.append(this.container, $('.model-configuration-list'));
		const listHeader = DOM.append(this.listContainer, $('.model-configuration-list-header'));
		DOM.append(listHeader, $('h3.model-configuration-list-title')).textContent = localize('modelConfigListTitle', "已配置模型");

		const addBtn = DOM.append(listHeader, $('button.model-configuration-add-btn'));
		DOM.append(addBtn, renderIcon(Codicon.add));
		addBtn.title = localize('addModel', "添加模型");
		addBtn.setAttribute('aria-label', addBtn.title);
		addBtn.onclick = () => this.onAddModel();

		this.renderModelList();

		// Right panel: config form
		this.formContainer = DOM.append(this.container, $('.model-configuration-form'));
		this.renderForm();
	}

	private renderModelList(): void {
		if (!this.listContainer) { return; }

		const previousScroll = this.listItems && { left: this.listItems.scrollLeft, top: this.listItems.scrollTop };
		this.listItems?.remove();
		const listItems = this.listItems = DOM.append(this.listContainer, $('.model-configuration-list-items'));

		this.groups = this.languageModelsConfigurationService.getLanguageModelsProviderGroups()
			.filter(g => g.vendor === AI_STUDIO_VENDOR_ID);

		this.listContainer.hidden = !this.groups.length;
		for (const group of this.groups) {
			const item = DOM.append(listItems, $('.model-configuration-list-item'));
			const select = DOM.append(item, $('button.model-configuration-select', { type: 'button' }));
			if (this.selectedGroup && this.selectedGroup.name === group.name) {
				item.classList.add('selected');
				select.setAttribute('aria-current', 'true');
			}

			// Icon
			const icon = DOM.append(select, $('.model-configuration-list-item-icon', { 'aria-hidden': 'true' }));
			const settings = group.settings?.[group.name] ?? {};
			const extension = settings['apiType'] === 'extension';
			if (extension) { DOM.append(icon, renderIcon(Codicon.extensions)); }
			else { this.renderProviderIcon(icon, findConfiguredProvider(settings)); }

			// Info (name + model)
			const info = DOM.append(select, $('.model-configuration-list-item-info'));
			const nameEl = DOM.append(info, $('span.model-configuration-list-item-name'));
			nameEl.textContent = group.name;

			const modelId = settings['modelId'] as string | undefined;
			if (modelId) {
				const modelIdEl = DOM.append(info, $('span.model-configuration-list-item-model'));
				modelIdEl.textContent = modelId;
			}
			if (extension) {
				const key = isStudioLLMKey(settings['endpoint']) ? settings['endpoint'] : '';
				const entry = this.providers.get(key);
				const unavailable = !entry || (entry.models && !entry.models.some(model => model.id === modelId));
				const source = DOM.append(info, $('span.model-configuration-list-item-model.model-configuration-list-item-source'));
				source.textContent = unavailable ? localize('studio.model.offline', '不可用 · {0}', key || localize('studio.model.extensions', '扩展模型')) : key;
				select.title = source.textContent;
			}

			if (!select.title) { select.title = modelId ? group.name + ' · ' + modelId : group.name; }
			select.onclick = () => this.onSelectGroup(group);

			const deleteBtn = DOM.append(item, $('button.model-configuration-list-item-delete'));
			DOM.append(deleteBtn, renderIcon(Codicon.trash));
			deleteBtn.title = localize('deleteModel', "删除模型");
			deleteBtn.setAttribute('aria-label', localize('studio.model.deleteNamed', '删除配置「{0}」', group.name));
			deleteBtn.onclick = (e) => {
				e.stopPropagation();
				void this.onDeleteGroup(group).catch(() => {
					this.notificationService.error(localize('studio.model.deleteFailed', '未能完整移除模型配置，请检查当前连接。'));
				});
			};
		}
		if (previousScroll) { listItems.scrollTo(previousScroll); }
	}

	private renderProviderIcon(icon: HTMLElement, provider: ProviderDefinition | undefined): void {
		clearNode(icon);
		icon.classList.toggle('has-provider-logo', !!provider?.logo);
		icon.dataset.provider = provider?.key ?? 'custom';
		icon.title = provider?.label ?? localize('studio.model.customProvider', '自定义供应商');
		if (provider?.logo) {
			const logo = DOM.append(icon, $('span.model-configuration-provider-logo'));
			logo.style.maskImage = asCSSUrl(FileAccess.asBrowserUri(`vs/workbench/contrib/chat/browser/chatManagement/media/providerLogos/${provider.logo}`));
		} else {
			icon.textContent = 'AI';
		}
	}

	private renderForm(addExtension = false): void {
		this.formRevision++;
		this.cancelModelListRequest();
		this.extensionForm.clear();
		this.sourceSwitch = undefined;
		this.recovery.clear();
		this.checks.clear();
		this.providerPicker.clear();
		this.modelIdPicker.clear();
		if (!this.formContainer) { return; }
		clearNode(this.formContainer);

		const group: ILanguageModelsProviderGroup = this.selectedGroup ?? { name: '', vendor: AI_STUDIO_VENDOR_ID };
		const settings = group.settings?.[group.name] ?? {};

		// —— Header ——
		const header = DOM.append(this.formContainer, $('.model-configuration-form-header'));
		const isNew = !group.name;
		const extension = isNew ? addExtension : settings['apiType'] === 'extension';
		DOM.append(header, $('h2.model-configuration-form-title')).textContent =
			isNew ? localize('newModel', "添加模型") : localize('editModel', "编辑模型");
		if (isNew) {
			const source = this.sourceSwitch = DOM.append(header, $('.model-configuration-source', { role: 'group', 'aria-label': localize('studio.model.source', '模型来源') }));
			source.hidden = !extension && !this.providers.list().length;
			for (const useExtension of [false, true]) {
				const choice = DOM.append(source, $<HTMLButtonElement>('button', { type: 'button', 'aria-pressed': String(extension === useExtension) },
					useExtension ? localize('studio.model.extensions', '扩展模型') : localize('studio.model.builtIn', '内置服务')));
				choice.classList.add(useExtension ? 'model-configuration-source-extension' : 'model-configuration-source-builtin');
				choice.onclick = () => {
					if (useExtension === extension) { return; }
					this.renderForm(useExtension);
					(this.extensionForm.value?.providerButton ?? this.nameInput)?.focus();
				};
			}
		}

		// —— Body ——
		const body = DOM.append(this.formContainer, $('.model-configuration-form-body'));
		if (extension) {
			this.nameInput = undefined;
			this.extensionForm.value = this.instantiationService.createInstance(ExtensionModelConfiguration, body, {
				name: group.name,
				key: isStudioLLMKey(settings['endpoint']) ? settings['endpoint'] : '',
				modelId: typeof settings['modelId'] === 'string' ? settings['modelId'] : '',
			}, (entry, model, name) => this.onSaveGroup(group, {
				name, modelId: model.id, endpoint: entry.key, apiType: 'extension',
				contextWindowTokens: model.contextWindowTokens, connection: { type: 'extension', entry, model },
			}));
			return;
		}

		// Select a destination before entering a key or requesting its model list.
		body.classList.add('model-configuration-builtin');
		const connSection = DOM.append(body, $('.model-configuration-form-section.model-configuration-fields'));
		const nameInput = this.nameInput = this.createFormField(connSection, localize('modelName', "配置名称"), 'text', group.name);
		nameInput.placeholder = localize('namePlaceholder', "例如：日常编程");

		// Provider selector
		const storedEndpoint = (settings['endpoint'] as string) ?? '';
		const storedApiType = (settings['apiType'] as string) ?? '';
		let currentProvider = findConfiguredProvider(settings);
		if (!currentProvider && storedEndpoint) {
			currentProvider = findProviderByKey('custom')!;
		}
		if (!currentProvider) {
			currentProvider = BUILTIN_PROVIDERS[0]; // default to OpenAI
		}

		const providerField = DOM.append(connSection, $('.model-configuration-form-field'));
		const providerId = defaultGenerator.nextId();
		DOM.append(providerField, $('label', { for: providerId }, localize('provider', "模型提供商")));
		const providerPicker = this.providerPicker.value = this.instantiationService.createInstance(ModelProviderPicker,
			providerField, providerId, currentProvider,
			provider => {
				if (provider.key !== 'custom') {
					endpointInput.value = provider.baseUrl;
				} else {
					endpointInput.value = '';
					endpointInput.focus();
				}
				apiTypeInput.value = provider.apiType;
				// eslint-disable-next-line no-restricted-syntax -- Integrate with an existing widget whose DOM nodes are not exposed as handles.
				const selectedIcon = this.listItems?.querySelector<HTMLElement>('.model-configuration-list-item.selected .model-configuration-list-item-icon');
				if (selectedIcon) { this.renderProviderIcon(selectedIcon, provider); }
				onConnectionChanged();
			},
			backwards => (backwards ? nameInput : endpointInput).focus(),
		);

		// Endpoint URL
		const endpointValue = storedEndpoint || currentProvider.baseUrl;
		const endpointInput = this.createFormField(connSection, localize('endpoint', "服务地址"), 'text', endpointValue);
		endpointInput.placeholder = 'https://api.example.com/v1';

		// API Type (hidden, derived from provider)
		const apiTypeInput = DOM.append(body, $('input')) as HTMLInputElement;
		apiTypeInput.type = 'hidden';
		apiTypeInput.value = storedApiType || currentProvider.apiType;
		const keylessLabel = DOM.append(connSection, $('label.model-configuration-keyless'));
		const keylessInput = DOM.append(keylessLabel, $<HTMLInputElement>('input', { type: 'checkbox' }));
		DOM.append(keylessLabel, $('span', {}, localize('studio.models.localOnly', '本机服务无需 API 密钥')));
		const apiKeyInput = this.createFormField(connSection, localize('studio.model.keyLabel', "API 密钥"), 'password', '');
		const keyHelp = DOM.append(apiKeyInput.parentElement!, $('span.model-configuration-key-hint', { id: defaultGenerator.nextId(), role: 'status' }));
		apiKeyInput.setAttribute('aria-describedby', keyHelp.id);
		apiKeyInput.autocomplete = 'new-password';
		apiKeyInput.placeholder = isNew ? localize('studio.model.enterKey', '输入模型服务的密钥') : localize('studio.model.keepKey', '留空以保留当前密钥');
		if (settings['apiKey']) {
			DOM.append(connSection, $('p')).textContent = localize('studio.model.legacyKey', '旧版明文密钥已停止自动使用，请重新输入密钥后保存。');
		}

		const modelIdInput = this.createFormField(connSection, localize('modelId', "模型 ID"), 'text', (settings['modelId'] as string) ?? '');
		modelIdInput.placeholder = localize('modelIdPlaceholder', "手动输入模型 ID");
		const modelIdField = modelIdInput.parentElement!;
		// eslint-disable-next-line no-restricted-syntax -- Integrate with an existing widget whose DOM nodes are not exposed as handles.
		const modelIdLabel = modelIdField.querySelector('label')!;
		const modelIdRow = DOM.append(modelIdField, $('.model-configuration-model-id-row'));
		modelIdRow.appendChild(modelIdInput);
		const modelIdPicker = this.modelIdPicker.value = this.instantiationService.createInstance(ModelConfigurationPicker,
			modelIdRow, defaultGenerator.nextId(), {
			triggerClassName: 'model-configuration-model-id-trigger',
			menuItemClassName: 'studio-model-id-menu-item',
			menuClassName: 'model-configuration-model-id-menu',
			menuLabel: localize('studio.models.choose', '选择模型 ID'),
			onChange: id => { modelIdInput.value = id; checks.resetModel(apiTypeInput.value); },
			onTab: backwards => (backwards ? (apiKeyInput.disabled ? keylessInput : apiKeyInput) : fetchModelsButton).focus(),
			filterThreshold: 8,
		});
		modelIdPicker.setHidden(true);
		const fetchModelsButton = DOM.append(modelIdRow, $<HTMLButtonElement>('button.model-configuration-fetch-models', { type: 'button' }, localize('studio.models.fetch', '获取模型列表')));
		const modelIdHelp = DOM.append(modelIdField, $('.model-configuration-model-id-help'));
		const modelListStatus = DOM.append(modelIdHelp, $('span.model-configuration-model-list-status', { id: defaultGenerator.nextId(), role: 'status', 'aria-live': 'polite' }));
		modelIdInput.setAttribute('aria-describedby', modelListStatus.id);
		modelIdPicker.button.setAttribute('aria-describedby', modelListStatus.id);
		const manualModelButton = DOM.append(modelIdHelp, $<HTMLButtonElement>('button.model-configuration-manual-model', { type: 'button', hidden: true }, localize('studio.models.manual', '手动输入')));
		const showManualModel = () => {
			modelIdInput.hidden = false;
			modelIdPicker.setHidden(true);
			manualModelButton.hidden = true;
			modelIdLabel.htmlFor = modelIdInput.id;
			fetchModelsButton.textContent = localize('studio.models.fetch', '获取模型列表');
		};
		const windows = new Map<string, number>();
		if (isModelContextWindow(settings['contextWindowTokens']) && modelIdInput.value && settings['apiType'] && settings['endpoint']) {
			windows.set(modelIdInput.value, settings['contextWindowTokens']);
		}
		const invalidateModelList = (cancelled = false) => {
			this.cancelModelListRequest();
			checks.setListStatus(cancelled ? 'cancelled' : 'unverified');
			showManualModel();
			modelListStatus.textContent = '';
			modelListStatus.classList.remove('error');
			modelIdRow.removeAttribute('aria-busy');
			fetchModelsButton.disabled = false;
			modelIdPicker.button.disabled = false;
		};
		manualModelButton.onclick = () => { invalidateModelList(); modelIdInput.focus(); };

		const localEndpoint = () => getLocalModelEndpoint(apiTypeInput.value, endpointInput.value.trim());
		let approval = getApprovedKeylessEndpoint(apiTypeInput.value, endpointInput.value.trim(), settings['keylessEndpoint']);
		const updateApproval = () => {
			keylessLabel.hidden = !localEndpoint();
			keylessInput.checked = !!approval;
			apiKeyInput.disabled = !!approval;
			if (approval) { apiKeyInput.value = ''; keyHelp.textContent = ''; }
		};
		updateApproval();
		const credential = async (apiType: string, endpoint: string) => {
			if (!endpoint) { throw new Error(localize('studio.models.endpointRequired', '请先填写服务地址。')); }
			const target = getAICredentialTarget(apiType, endpoint);
			return getApprovedKeylessEndpoint(apiType, endpoint, approval)
				?? (apiKeyInput.value.trim() || await this.keychainService.getApiKey(target) || '');
		};
		const checks = this.checks.value = new ModelConfigurationChecks(body, () => {
			fetchModelsButton.click();
		}, async (capability, signal) => {
			const apiType = apiTypeInput.value;
			const endpoint = endpointInput.value.trim();
			const modelId = modelIdInput.value.trim();
			await probeModelCapability({ capability, apiType, endpoint, modelId, credential: await credential(apiType, endpoint), signal });
		}, () => ({
			apiType: apiTypeInput.value, endpoint: endpointInput.value.trim(),
			modelId: modelIdInput.value.trim(), keyless: !!approval,
		}));
		const resetChecks = () => checks.resetModel(apiTypeInput.value);
		const feedback = DOM.$('span.model-configuration-error', { id: defaultGenerator.nextId(), role: 'alert' });
		let invalid: HTMLInputElement | undefined;
		const clearError = () => {
			if (!invalid) { return; }
			invalid.removeAttribute('aria-invalid');
			invalid.removeAttribute('aria-errormessage');
			invalid = undefined;
			feedback.remove();
		};
		const showError = (field: ModelField, message: string) => {
			if (!body.isConnected) { return; }
			clearError();
			invalid = { name: nameInput, endpoint: endpointInput, apiKey: apiKeyInput, modelId: modelIdInput }[field];
			invalid.setAttribute('aria-invalid', 'true');
			invalid.setAttribute('aria-errormessage', feedback.id);
			const container = invalid === modelIdInput ? modelIdField : invalid.parentElement!;
			DOM.append(container, feedback);
			feedback.textContent = message;
			container.scrollIntoView({ block: 'nearest' });
			invalid.focus();
		};
		connSection.oninput = e => { if (e.target === invalid || e.target === keylessInput) { clearError(); } };
		const recovery = this.recovery.value = new ModelCredentialRecovery(connSection, this.keychainService, apiKeyInput, endpointInput, apiTypeInput, () => {
			invalidateModelList();
			resetChecks();
		});
		resetChecks();
		modelIdInput.oninput = () => {
			if (this.modelListRequest) { invalidateModelList(); }
			resetChecks();
		};
		keylessInput.onchange = () => {
			approval = keylessInput.checked ? localEndpoint() : undefined;
			updateApproval();
			recovery.reset();
			invalidateModelList();
			resetChecks();
		};
		const credentialTarget = () => {
			try {
				if (!endpointInput.value.trim()) { return undefined; }
				const target = getAICredentialTarget(apiTypeInput.value, endpointInput.value.trim());
				return `${target.provider}:${target.origin}`;
			} catch { return undefined; }
		};
		let enteredKeyTarget = credentialTarget();
		const onConnectionChanged = () => {
			if (invalid === endpointInput || invalid === apiKeyInput) { clearError(); }
			windows.clear();
			approval = undefined;
			updateApproval();
			resetChecks();
			const target = credentialTarget();
			const clearedKey = !!apiKeyInput.value && target !== enteredKeyTarget;
			if (clearedKey) { apiKeyInput.value = ''; }
			recovery.reset();
			enteredKeyTarget = target;
			invalidateModelList();
			if (clearedKey) { keyHelp.textContent = localize('studio.models.connectionChanged', '服务已更改，已清空刚才输入的密钥。'); }
		};
		endpointInput.oninput = onConnectionChanged;
		apiKeyInput.oninput = () => { keyHelp.textContent = ''; enteredKeyTarget = credentialTarget(); recovery.reset(); invalidateModelList(); resetChecks(); };
		fetchModelsButton.onclick = async () => {
			if (this.modelListRequest) {
				invalidateModelList(true);
				modelListStatus.textContent = localize('studio.models.cancelled', '已取消获取模型列表。');
				return;
			}
			if (invalid === modelIdInput) { clearError(); }

			modelIdPicker.close();
			modelIdPicker.button.disabled = true;
			const controller = this.modelListRequest = new AbortController();
			const isCurrent = () => this.modelListRequest === controller && !controller.signal.aborted && this.formContainer?.contains(body);
			const endpoint = endpointInput.value.trim();
			const apiType = apiTypeInput.value;
			checks.setListStatus('pending');
			fetchModelsButton.textContent = localize('studio.models.cancelFetch', '取消获取');
			modelIdRow.setAttribute('aria-busy', 'true');
			modelListStatus.classList.remove('error');
			modelListStatus.textContent = localize('studio.models.fetchingStatus', '正在获取可用模型…');
			try {
				// Fetch against the unsaved form. Only reuse a secret bound to this
				// provider/origin; discovery must not save or switch the active model.
				const auth = await credential(apiType, endpoint);
				if (!isCurrent()) { return; }
				const models = await discoverModels({ endpoint, apiType, ...(typeof auth === 'string' ? { apiKey: auth } : { allowKeyless: true }), signal: controller.signal });
				if (!isCurrent()) { return; }
				checks.setListStatus('verified');
				windows.clear();
				for (const model of models) {
					if (model.contextWindowTokens) { windows.set(model.id, model.contextWindowTokens); }
				}
				if (!models.length) {
					showManualModel();
					modelListStatus.textContent = localize('studio.models.empty', '服务未返回可用模型，可以继续手动输入模型 ID。');
					return;
				}
				const focusPicker = DOM.isAncestorOfActiveElement(modelIdRow);
				const currentId = modelIdInput.value.trim();
				const options: ModelConfigurationPickerItem[] = [];
				if (currentId && !models.some(model => model.id === currentId)) {
					options.push({ id: currentId, label: localize('studio.models.currentId', '{0}（当前值，未在列表中）', currentId) });
				}
				for (const model of models) {
					options.push({ id: model.id, label: model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id });
				}
				modelIdPicker.setOptions(options, currentId || models[0].id);
				modelIdInput.value = modelIdPicker.value;
				if (currentId !== modelIdInput.value) { resetChecks(); }
				modelIdInput.hidden = true;
				modelIdPicker.setHidden(false);
				modelIdPicker.button.disabled = false;
				manualModelButton.hidden = false;
				modelIdLabel.htmlFor = modelIdPicker.button.id;
				modelListStatus.textContent = localize('studio.models.fetched', '已获取 {0} 个模型', models.length);
				if (focusPicker) { modelIdPicker.button.focus(); }
			} catch (error) {
				if (!isCurrent()) { return; }
				checks.setListStatus('failed', error);
				showManualModel();
				modelListStatus.classList.add('error');
				modelListStatus.textContent = localize('studio.models.fetchFailed', '{0} 可继续手动输入模型 ID。', error instanceof ModelDiscoveryError ? error.message : localize('studio.models.fetchFailedUnknown', '请核对服务地址和凭据。'));
			} finally {
				if (isCurrent()) {
					this.modelListRequest = undefined;
					fetchModelsButton.disabled = false;
					modelIdPicker.button.disabled = false;
					modelIdRow.removeAttribute('aria-busy');
					fetchModelsButton.textContent = modelIdPicker.button.hidden ? localize('studio.models.fetch', '获取模型列表') : localize('studio.models.refresh', '刷新列表');
				}
			}
		};

		// —— Actions ——
		const actions = DOM.append(body, $('.model-configuration-form-actions'));
		DOM.append(actions, $('span.model-configuration-save-note', undefined, localize('studio.model.defaultNote', '保存后将设为默认模型')));
		const saveBtn = DOM.append(actions, $('button.model-configuration-save-btn'));
		saveBtn.textContent = isNew
			? localize('addModelBtn', "添加模型")
			: localize('save', "保存配置");
		saveBtn.onclick = async () => {
			if (saveBtn.getAttribute('aria-busy') === 'true') { return; }
			clearError();
			saveBtn.setAttribute('aria-busy', 'true');
			await this.onSaveGroup(group, {
				name: nameInput.value.trim(),
				modelId: modelIdInput.value.trim(),
				endpoint: endpointInput.value.trim(),
				apiType: apiTypeInput.value,
				connection: { type: 'builtin', apiKey: apiKeyInput.value.trim(), providerKey: providerPicker.value, keylessEndpoint: approval },
				contextWindowTokens: windows.get(modelIdInput.value.trim()),
			}, showError).finally(() => saveBtn.removeAttribute('aria-busy'));
		};
	}

	private createFormField(parent: HTMLElement, label: string, type: string, value: string): HTMLInputElement {
		const field = DOM.append(parent, $('.model-configuration-form-field'));
		const id = defaultGenerator.nextId();
		DOM.append(field, $('label', { for: id }, label));
		const input = DOM.append(field, $<HTMLInputElement>('input', { id, type }));
		input.value = value;
		return input;
	}

	private async onSaveGroup(
		originalGroup: ILanguageModelsProviderGroup,
		data: ModelConfigFormData,
		invalid: (field: ModelField, message: string) => void = (_, message) => this.notificationService.warn(message),
	): Promise<void> {
		if (!data.name) {
			invalid('name', localize('nameRequired', "模型名称不能为空"));
			return;
		}

		if (!data.modelId) {
			invalid('modelId', localize('studio.model.idRequired', "请输入模型 ID。"));
			return;
		}
		if (!data.endpoint) {
			invalid('endpoint', localize('studio.models.endpointRequired', '请先填写服务地址。'));
			return;
		}
		if (originalGroup.name !== data.name && this.groups.some(group => group.name === data.name)) {
			invalid('name', localize('studio.model.nameExists', "已存在名为「{0}」的配置，请使用其他名称。", data.name));
			return;
		}

		const revision = this.formRevision;
		const connection = data.connection;
		const extensionForm = this.extensionForm.value;
		const keylessEndpoint = connection.type === 'builtin' ? getApprovedKeylessEndpoint(data.apiType, data.endpoint, connection.keylessEndpoint) : undefined;
		const capabilities = connection.type === 'extension' ? effectiveStudioLLMCapabilities(connection.entry, connection.model) : undefined;
		const previousVision = originalGroup.settings?.[originalGroup.name]?.['vision'];
		const updatedGroup: ILanguageModelsProviderGroup = {
			vendor: AI_STUDIO_VENDOR_ID,
			name: data.name,
			settings: {
				[data.name]: {
					modelId: data.modelId,
					endpoint: data.endpoint,
					apiType: data.apiType,
					...(isModelContextWindow(data.contextWindowTokens) && { contextWindowTokens: data.contextWindowTokens }),
					...(keylessEndpoint ? { keylessEndpoint } : {}),
					...(connection.type === 'extension'
						? { vision: !!capabilities?.vision, tools: !!capabilities?.tools }
						: { providerKey: connection.providerKey, ...(typeof previousVision === 'boolean' && { vision: previousVision }) }),
				}
			}
		};

		try {
			if (connection.type === 'builtin') {
				const hasLegacyKey = !!originalGroup.settings?.[originalGroup.name]?.['apiKey'];
				if (hasLegacyKey && !connection.apiKey) {
					invalid('apiKey', localize('studio.model.legacyKey', '旧版明文密钥已停止自动使用，请重新输入密钥后保存。'));
					return;
				}
				// Do not publish a model selection if storing its new credential fails.
				let target;
				try { target = getAICredentialTarget(data.apiType, data.endpoint); }
				catch {
					invalid('endpoint', localize('studio.model.invalidAddress', '请输入有效的 HTTP 或 HTTPS 服务地址，地址中不能包含用户名或密码。'));
					return;
				}
				if (!keylessEndpoint) {
					if (connection.apiKey) {
						await this.keychainService.setApiKey(connection.apiKey, target, { requirePersisted: hasLegacyKey || !!this.keychainService.migrationState });
					} else {
						const stored = await this.keychainService.getApiKey(target);
						try { getModelRequestKey(data.apiType, data.endpoint, stored ?? ''); }
						catch {
							invalid('apiKey', localize('studio.model.keyNeeded', '请输入此服务的 API 密钥。'));
							return;
						}
					}
				}
			}
			if (!originalGroup.name) {
				await this.languageModelsConfigurationService.addLanguageModelsProviderGroup(updatedGroup);
			} else {
				await this.languageModelsConfigurationService.updateLanguageModelsProviderGroup(originalGroup, updatedGroup);
			}

			if (connection.type === 'extension' && !extensionForm?.isCurrent(connection.entry, connection.model)) {
				this.renderModelList();
				this.notificationService.warn(localize('studio.model.changed', '配置已保存。扩展模型已变化，请重新选择后使用。'));
				return;
			}
			await selectAIModel(this.configurationService, {
				name: data.name, modelId: data.modelId, apiType: data.apiType, endpoint: data.endpoint, keylessEndpoint
			});
			// A pending save may finish after the user started another draft.
			if (this.formRevision !== revision) {
				this.renderModelList();
				return;
			}
			this.groups = this.languageModelsConfigurationService.getLanguageModelsProviderGroups()
				.filter(g => g.vendor === AI_STUDIO_VENDOR_ID);
			this.selectedGroup = this.groups.find(g => g.name === data.name);
			this.renderModelList();
			this.renderForm();
			if (this.isVisible()) { this.focus(); }
		} catch (err) {
			this.notificationService.error(localize('saveFailed', "无法保存模型配置。{0}", err instanceof Error ? err.message : String(err)));
		}
	}

	private onSelectGroup(group: ILanguageModelsProviderGroup): void {
		this.selectedGroup = group;
		this.renderModelList();
		this.renderForm();
		this.focus();
	}

	private onAddModel(): void {
		const newGroup: ILanguageModelsProviderGroup = {
			vendor: AI_STUDIO_VENDOR_ID,
			name: '',
			settings: {}
		};
		this.selectedGroup = newGroup;
		this.renderModelList();
		this.renderForm();

		this.nameInput?.focus();
	}

	private async onDeleteGroup(group: ILanguageModelsProviderGroup): Promise<void> {
		await this.languageModelsConfigurationService.removeLanguageModelsProviderGroup(group);
		await clearRemovedAIModel(this.configurationService, group.name);
		const removedSelection = this.selectedGroup?.name === group.name;
		if (removedSelection) { this.selectedGroup = undefined; }
		this.renderModelList();
		if (removedSelection) { this.renderForm(); }
		if (this.isVisible()) { this.focus(); }
	}

	override async setInput(input: ModelConfigurationEditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		await super.setInput(input, options, context, token);
		if (this.dimension) {
			this.layout(this.dimension);
		}
		this.groups = this.languageModelsConfigurationService.getLanguageModelsProviderGroups()
			.filter(g => g.vendor === AI_STUDIO_VENDOR_ID);
		this.selectedGroup = this.groups.find(group => group.name === this.configurationService.getValue<string>('ai.modelName')) ?? this.groups[0];
		this.renderModelList();
		this.renderForm();
	}

	override layout(dimension: Dimension): void {
		if (this.dimension?.width !== dimension.width || this.dimension?.height !== dimension.height) {
			this.extensionForm.value?.close();
			this.providerPicker.value?.close();
			this.modelIdPicker.value?.close();
		}
		this.dimension = dimension;
		if (this.container) {
			this.container.style.width = `${dimension.width}px`;
			this.container.style.height = `${dimension.height}px`;
		}
	}

	override focus(): void {
		super.focus();
		if (this.container && !DOM.isAncestorOfActiveElement(this.container)) {
			(this.extensionForm.value?.providerButton ?? this.nameInput)?.focus();
		}
	}

	override clearInput(): void {
		this.formRevision++;
		this.cancelModelListRequest();
		this.extensionForm.clear();
		this.sourceSwitch = undefined;
		this.recovery.clear();
		this.checks.clear();
		this.providerPicker.clear();
		this.modelIdPicker.clear();
		super.clearInput();
	}

	protected override setEditorVisible(visible: boolean): void {
		if (!visible) {
			this.extensionForm.value?.close();
			this.providerPicker.value?.close();
			this.modelIdPicker.value?.close();
		}
		super.setEditorVisible(visible);
	}

	private cancelModelListRequest(): void {
		this.modelListRequest?.abort();
		this.modelListRequest = undefined;
	}

	override dispose(): void {
		this.cancelModelListRequest();
		super.dispose();
	}
}
