/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Playwright runs this function in the actual desktop renderer.
export async function connect({ cwd, command, nodeBin, sample }) {
	const base = location.href.split('/out/')[0] + '/out/vs/';
	const [
		{ WorkbenchContributionsRegistry }, { IMcpRegistry }, { IMcpService }, { ILanguageModelToolsService }, { IChatAgentService },
		{ IAIModelService }, { ICommandService }, { observableValue, autorun }, { CancellationToken, CancellationTokenSource },
		{ IExtensionService }, { IChatWidgetService }, { IChatToolInvocation, ToolConfirmKind }, { IConfigurationService, ConfigurationTarget },
		{ connectStudioMcp, prepareStudioMcp, studioMcpLive, studioMcpIssue }, { usesMcpSandboxRuntime }, { IAIAgentService }, { IFileService }, { URI },
	] = await Promise.all([
		'workbench/common/contributions', 'workbench/contrib/mcp/common/mcpRegistryTypes', 'workbench/contrib/mcp/common/mcpTypes',
		'workbench/contrib/chat/common/tools/languageModelToolsService', 'workbench/contrib/chat/common/participants/chatAgents',
		'platform/ai/browser/aiModelService', 'platform/commands/common/commands', 'base/common/observable', 'base/common/cancellation',
		'workbench/services/extensions/common/extensions', 'workbench/contrib/chat/browser/chat', 'workbench/contrib/chat/common/chatService/chatService',
		'platform/configuration/common/configuration', 'workbench/contrib/aiChat/browser/studioMcp', 'workbench/contrib/mcp/common/mcpSandboxService',
		'platform/ai/browser/aiAgentService', 'platform/files/common/files', 'base/common/uri',
	].map(name => import(base + name + '.js')));
	const services = WorkbenchContributionsRegistry.INSTANCE.instantiationService;
	const { registry, mcp, tools, agents, model, commands, extensions, widgets, config, core, files } = services.invokeFunction(a => ({
		registry: a.get(IMcpRegistry), mcp: a.get(IMcpService), tools: a.get(ILanguageModelToolsService), agents: a.get(IChatAgentService),
		model: a.get(IAIModelService), commands: a.get(ICommandService), extensions: a.get(IExtensionService), widgets: a.get(IChatWidgetService),
		config: a.get(IConfigurationService), core: a.get(IAIAgentService), files: a.get(IFileService),
	}));
	await extensions.whenInstalledExtensionsRegistered();
	await commands.executeCommand('ai.chat.open');
	const widget = widgets.lastFocusedWidget ?? await widgets.revealWidget();
	const session = widget.viewModel.model;
	const id = mode => 'stdio-' + mode;
	const server = mode => mcp.servers.get().find(s => s.definition.id === id(mode));
	const native = mode => [...tools.getTools(undefined)].filter(t => t.source.type === 'mcp' && t.source.definitionId === id(mode));
	const sandbox = { network: { allowedDomains: [], deniedDomains: [] }, filesystem: { allowWrite: [cwd], denyRead: [], denyWrite: [cwd + '/readonly'] } };
	const registration = (name, modes, remoteAuthority) => registry.registerCollection({
		id: name, label: name, remoteAuthority, trustBehavior: 0, scope: 1, configTarget: ConfigurationTarget.USER_LOCAL, order: 1,
		serverDefinitions: observableValue(name, modes.map(mode => ({
			id: id(mode), label: 'Fixture ' + mode, cacheNonce: 'v1', ...(mode === 'plain' ? {} : { sandboxEnabled: true }),
			launch: {
				type: 1, cwd, command, args: ['server.mjs', mode], env: { PATH: nodeBin, HOME: cwd },
				sandbox: mode === 'plain' ? undefined : sandbox,
			},
		}))),
	});
	const disposables = [
		registration('local-fixtures', ['local', 'plain'], null),
		// A synthetic remote collection only tests Studio's local eligibility check.
		registration('remote-fixtures', ['remote'], 'fixture-remote'),
	];
	const blocked = ['plain', 'remote'];
	let attempted = false, turn, settings, number = 0;
	disposables.push(autorun(reader => {
		for (const item of mcp.servers.read(reader)) {
			if (blocked.some(mode => item.definition.id === id(mode)) && item.connection.read(reader)) { attempted = true; }
		}
	}));
	const status = () => {
		const local = server('local'), launch = local?.connection.get()?.launchDefinition;
		return {
			attempted, unsupported: blocked.every(mode => server(mode) && studioMcpIssue(server(mode)) === 'unsupported' && !native(mode).length),
			registered: native('local').length, wrapped: !!launch && usesMcpSandboxRuntime(launch),
			live: !!local && studioMcpLive(local), state: local?.connectionState.get().state, issue: local && studioMcpIssue(local),
		};
	};

	// Only the model is stubbed. Tool dispatch and confirmation use the same
	// native service and invocation objects as an interactive Studio turn.
	Object.defineProperty(model, 'streamChat', { configurable: true, value: (messages, offers, _options, cb) => {
		const { data, tool } = turn;
		data.requests++;
		const visible = offers.filter(t => t.name.startsWith('mcp_') && t.name.includes('fixture_'));
		data.offered = visible.length;
		const match = visible.find(t => t.name.includes(tool));
		if (data.requests === 1 && match) {
			cb.onToolUse(match.name, {}, 'stdio-call-' + number);
			cb.onDone('tool_use');
		} else {
			const result = JSON.stringify(messages.at(-1));
			data.read = result.includes(sample);
			data.blocked = result.includes('WRITE_BLOCKED');
			cb.onToken('Done');
			cb.onDone('end_turn');
		}
		return new AbortController();
	} });
	const approval = () => turn.native.response.response.value.find(part => part.kind === 'toolInvocation' && part.state?.get().type === 1);
	return {
		status,
		ready: () => registry.delegates.get().length > 0 && ['local', ...blocked].every(mode => !!server(mode)),
		async manual(mode) {
			const connected = await connectStudioMcp(server(mode), config);
			if (connected && mode === 'local') {
				const launch = server(mode).connection.get().launchDefinition;
				const index = launch.args.indexOf('--settings');
				if (index >= 0 && usesMcpSandboxRuntime(launch)) { settings = URI.file(launch.args[index + 1]); }
			}
			return connected;
		},
		settingsPresent: () => !!settings && files.exists(settings),
		released: async () => !server('local') && !!settings && !await files.exists(settings),
		async automatic() {
			await config.updateValue('chat.mcp.autostart', 'newAndOutdated', ConfigurationTarget.USER_LOCAL);
			const catalog = await prepareStudioMcp(mcp, config, CancellationToken.None);
			return catalog.ready() && native('local').every(tool => catalog.bind(tool.source.collectionId, tool.source.definitionId, tool.id)?.current());
		},
		begin(tool) {
			number++;
			const message = 'Run the synthetic check';
			const native = session.addRequest({ text: message, parts: [] }, { variables: [] }, 0);
			const request = { sessionResource: session.sessionResource, requestId: native.id, agentId: 'ai-studio.chat', message, variables: { variables: [] }, location: 'panel' };
			const source = new CancellationTokenSource(), data = { requests: 0 };
			turn = { native, tool, source, data };
			agents.invokeAgent(request.agentId, request, () => {}, [], source.token).then(result => {
				data.error = !!result.errorDetails;
				data.cancelled = result.metadata?.studioInput?.cancelled === true;
				data.outcome = core.steps.find(step => step.type === 'tool_result')?.outcome;
			}, () => { data.error = true; }).finally(() => { data.done = true; source.dispose(); });
		},
		data: () => turn?.data,
		pending: () => !!approval(),
		confirm(allow) {
			const part = approval();
			if (!part || part.source.definitionId !== id('local') || !native('local').some(t => t.id === part.toolId && t.displayName === turn.tool)) { return false; }
			return IChatToolInvocation.confirmWith(part, { type: allow ? ToolConfirmKind.UserAction : ToolConfirmKind.Denied });
		},
		cancel: () => turn.source.cancel(),
		async disable() {
			mcp.enablementModel.setEnabled(id('local'), 0);
			await server('local').stop();
		},
		dispose: () => { for (const entry of disposables) { entry.dispose(); } },
	};
}
