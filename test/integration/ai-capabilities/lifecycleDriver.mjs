/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Runs in the isolated workbench. Keep native request objects, configuration,
// authorization data and model/tool payloads in process. Return only indicators.
export async function connect({ ports, marker }) {
	const base = location.href.split('/out/')[0] + '/out/vs/';
	const [
		{ WorkbenchContributionsRegistry }, { IMcpRegistry }, { IMcpService }, { ILanguageModelToolsService }, { ILanguageModelsService },
		{ IChatAgentService }, { IAIModelService }, { ICommandService }, { observableValue }, { URI }, { CancellationTokenSource },
		{ createStudioExternalTools }, { IExtensionService }, { IChatWidgetService }, { IChatToolInvocation, ToolConfirmKind },
		{ studioMcpId }, { IConfigurationService, ConfigurationTarget }, { IAIAgentService },
	] = await Promise.all([
		'workbench/common/contributions', 'workbench/contrib/mcp/common/mcpRegistryTypes', 'workbench/contrib/mcp/common/mcpTypes',
		'workbench/contrib/chat/common/tools/languageModelToolsService', 'workbench/contrib/chat/common/languageModels',
		'workbench/contrib/chat/common/participants/chatAgents', 'platform/ai/browser/aiModelService', 'platform/commands/common/commands',
		'base/common/observable', 'base/common/uri', 'base/common/cancellation', 'workbench/contrib/aiChat/browser/studioExternalTools',
		'workbench/services/extensions/common/extensions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/chat/common/chatService/chatService',
		'workbench/contrib/aiChat/browser/studioMcp', 'platform/configuration/common/configuration', 'platform/ai/browser/aiAgentService',
	].map(name => import(base + name + '.js')));
	const services = WorkbenchContributionsRegistry.INSTANCE.instantiationService;
	const { registry, mcp, tools, models, agents, model, commands, extensions, widgets, config, core } = services.invokeFunction(a => ({
		registry: a.get(IMcpRegistry), mcp: a.get(IMcpService), tools: a.get(ILanguageModelToolsService), models: a.get(ILanguageModelsService),
		agents: a.get(IChatAgentService), model: a.get(IAIModelService), commands: a.get(ICommandService), extensions: a.get(IExtensionService),
		widgets: a.get(IChatWidgetService), config: a.get(IConfigurationService), core: a.get(IAIAgentService),
	}));
	await extensions.whenInstalledExtensionsRegistered();
	await commands.executeCommand('ai.chat.open');
	const widget = widgets.lastFocusedWidget ?? await widgets.revealWidget();
	const session = widget.viewModel.model;
	const id = peer => 'lifecycle-' + peer;
	const server = peer => mcp.servers.get().find(s => s.definition.id === id(peer));
	const native = peer => [...tools.getTools(undefined)].find(t => t.source.type === 'mcp' && t.source.definitionId === id(peer) && t.displayName === 'fixture_read');
	const definitions = observableValue('lifecycle', ['A', 'B'].map(peer => ({
		id: id(peer), label: 'Fixture ' + peer, cacheNonce: 'v1',
		launch: { type: 2, uri: URI.parse('http://127.0.0.1:' + ports[peer] + '/mcp'), headers: [] },
	})));
	const registration = registry.registerCollection({
		id: 'lifecycle', label: 'Lifecycle', remoteAuthority: null, trustBehavior: 0, scope: 1, configTarget: ConfigurationTarget.USER_LOCAL, order: 1,
		serverDefinitions: definitions,
	});
	const key = 'ai.mcp.requiredServers';
	let round, menu, keyA, sequence = 0, leaked = false;
	const requiredId = () => keyA ??= studioMcpId(server('A'));
	const steps = core.onDidAddStep(step => { leaked ||= step.content?.includes('LATE_REPLY') === true; });
	const names = {};
	const approval = () => round?.native.response.response.value.find(part => part.kind === 'toolInvocation' && part.state?.get().type === 1);
	const approve = (part, allow) => IChatToolInvocation.confirmWith(part, { type: allow ? ToolConfirmKind.UserAction : ToolConfirmKind.Denied });
	// Only the model is stubbed. The real agent owns discovery, tool selection,
	// native confirmation, dispatch, result handling and cancellation.
	Object.defineProperty(model, 'streamChat', { configurable: true, value: (messages, offered, _options, cb) => {
		const { request, data, plan } = round;
		const current = createStudioExternalTools(request, tools, models);
		for (const peer of ['A', 'B']) {
			const tool = current.find(t => t.identity.id === native(peer)?.id);
			if (tool) { names[peer] = tool.definition.name; }
		}
		const has = peer => offered.some(t => t.name === names[peer]);
		data.offers.push({ A: has('A'), B: has('B') });
		const result = JSON.stringify(messages.at(-1));
		data.callTimeout ||= result.includes('调用超时');
		data.peerResult ||= result.includes('PEER_REPLY');
		leaked ||= JSON.stringify(messages).includes('LATE_REPLY');
		const target = plan[data.offers.length - 1];
		if (target && has(target)) {
			cb.onToolUse(names[target], { value: marker }, 'call-' + sequence + '-' + data.offers.length);
			cb.onDone('tool_use');
		} else {
			data.missing ||= !!target;
			cb.onToken('Done');
			cb.onDone('end_turn');
		}
		return new AbortController();
	} });
	return {
		ready: () => registry.delegates.get().length > 0 && !!server('A') && !!server('B'),
		catalog: () => ({ A: !!native('A'), B: !!native('B') }),
		required: on => config.updateValue(key, on ? [requiredId()] : [], ConfigurationTarget.USER_LOCAL),
		isRequired: () => config.inspect(key).userLocalValue?.includes(requiredId()) ?? false,
		removeA: () => definitions.set(definitions.get().filter(definition => definition.id !== id('A')), undefined),
		missing: () => !server('A') && !!server('B'),
		restart: async () => {
			await server('A').stop();
			await commands.executeCommand('workbench.mcp.startServer', id('A'), { waitForLiveTools: true });
		},
		disable: async () => {
			round.stale = approval();
			mcp.enablementModel.setEnabled(id('A'), 0);
			await server('A').stop();
		},
		lateApproval: () => { approve(round.stale, true); },
		begin(plan) {
			sequence++;
			const native = session.addRequest({ text: marker, parts: [] }, { variables: [] }, 0);
			const request = { sessionResource: session.sessionResource, requestId: native.id, agentId: 'ai-studio.chat', message: marker, variables: { variables: [] }, location: 'panel' };
			const source = new CancellationTokenSource();
			const data = { offers: [], startupTimeout: false, callTimeout: false, peerResult: false, missing: false };
			round = { native, request, source, data, plan };
			const progress = parts => {
				for (const part of parts) {
					const message = part.content?.value ?? '';
					if (typeof message !== 'string') { continue; }
					if (part.kind === 'warning') { data.startupTimeout ||= message.includes('启动超时'); }
					leaked ||= message.includes('LATE_REPLY');
				}
			};
			agents.invokeAgent(request.agentId, request, progress, [], source.token).then(result => {
				data.error = !!result.errorDetails;
				data.requiredFailure = result.errorDetails?.message?.includes('必需') ?? false;
				data.cancelled = result.metadata?.studioInput?.cancelled === true;
			}, () => { data.rejected = true; }).finally(() => { data.done = true; source.dispose(); });
		},
		data: () => round?.data,
		pending: () => !!approval(),
		matches: peer => approval()?.source.definitionId === id(peer) && approval()?.toolId === native(peer)?.id,
		decide: allow => { approve(approval(), allow); },
		cancel: () => round.source.cancel(),
		clean: () => !leaked && !core.steps.some(step => step.content?.includes('LATE_REPLY')),
		open: () => { menu = commands.executeCommand('aiStudio.capabilities.open', 'mcp'); },
		closed: () => menu,
		dispose: () => { steps.dispose(); registration.dispose(); },
	};
}
