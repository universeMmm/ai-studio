/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceTimeout } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { autorun, IReader, observableFromEvent, observableSignalFromEvent, observableValue } from '../../../../base/common/observable.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { isStudioAdvancedMode } from '../../../common/studioMode.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { ContributionEnablementState, isContributionEnabled } from '../../chat/common/enablement.js';
import { McpCommandIds } from '../../mcp/common/mcpCommandIds.js';
import { IMcpServer, IMcpService, McpConnectionState, McpServerCacheState, McpServerDefinition, McpServerTransportType } from '../../mcp/common/mcpTypes.js';
import { connectStudioMcp, disconnectStudioMcp, onDidChangeStudioMcpIssue, studioMcpId, studioMcpIssue, studioMcpLive, studioMcpSettings, studioMcpSupported } from './studioMcp.js';
import './media/studioMcpPicker.css';

interface Item extends IQuickPickItem {
	readonly id: string;
	readonly server?: IMcpServer;
	readonly definition?: McpServerDefinition;
}

interface View {
	title: string;
	placeholder: string;
	prompt?: string;
	busy?: boolean;
	items: Item[];
}

// Use the native picker for keyboard navigation, accessible labels and contrast.
// Preserve the focused server while discovery or another request updates its status.
async function pick(input: IQuickInputService, render: (reader: IReader, showIds: boolean) => View, back: boolean, focus?: string): Promise<Item | undefined> {
	const store = new DisposableStore();
	const picker = store.add(input.createQuickPick<Item>());
	const issues = observableSignalFromEvent(picker, onDidChangeStudioMcpIssue);
	const showIds = observableValue(picker, false);
	picker.matchOnDescription = picker.matchOnDetail = true;
	picker.keepScrollPosition = true;
	if (back) { picker.buttons = [input.backButton]; }
	else {
		store.add(picker.onDidChangeValue(value => showIds.set(/^(?:#[a-f0-9]{0,6}|[a-f0-9]{6})$/i.test(value.trim()), undefined)));
	}
	try {
		return await new Promise<Item | undefined>(resolve => {
			store.add(picker.onDidHide(() => resolve(undefined)));
			store.add(picker.onDidTriggerButton(() => resolve({ id: 'back', label: '' })));
			store.add(picker.onDidAccept(() => {
				const item = picker.selectedItems[0] ?? picker.activeItems[0];
				if (item && picker.items.includes(item)) { resolve(item); }
			}));
			store.add(autorun(reader => {
				issues.read(reader);
				const view = render(reader, showIds.read(reader));
				const active = picker.activeItems[0];
				picker.title = view.title;
				picker.placeholder = view.placeholder;
				picker.prompt = view.prompt;
				picker.busy = !!view.busy;
				picker.ariaLabel = [view.title, view.placeholder, view.prompt].filter(Boolean).join(' · ');
				picker.items = view.items;
				if (active || focus) {
					const next = view.items.find(item => active ? item.id === active.id && item.server === active.server && item.definition === active.definition : item.id === focus);
					picker.activeItems = next ? [next] : [];
					focus = undefined;
				}
			}));
			picker.show();
		});
	} finally {
		picker.hide();
		store.dispose();
	}
}

// Server-controlled metadata can contain commands, addresses, paths or credentials.
// Keep simple display names only. Never surface launch options or raw transport errors.
function displayName(value: string | undefined): string | undefined {
	const name = value?.trim();
	return name && /^[\p{L}\p{N}_][\p{L}\p{N} ._-]{0,47}$/u.test(name)
		&& !/(?:bearer|password|secret|token|api[ _-]?key|^sk-|[a-z0-9_-]{28}|\.[a-z]{2,}\b|\d+\.\d+\.\d+\.\d+)/i.test(name) ? name : undefined;
}

function executionHost(server: IMcpServer, reader: IReader) {
	const definition = server.readDefinitions().read(reader);
	const launch = server.connection.read(reader)?.launchDefinition ?? definition.server?.launch;
	if (!launch || !definition.collection) { return { label: localize('studio.mcp.unknownLocation', '执行位置待确认') }; }
	const remote = !!definition.collection.remoteAuthority;
	if (launch.type === McpServerTransportType.HTTP) {
		const label = remote ? localize('studio.mcp.httpRemote', 'HTTP 服务端执行 · 远程宿主发起') : localize('studio.mcp.http', 'HTTP 服务端执行 · 本机发起');
		return { label, type: launch.type };
	}
	const label = remote ? localize('studio.mcp.remoteHost', '远程宿主 · stdio 子进程') : localize('studio.mcp.localHost', '本机程序 · stdio · 需要沙箱');
	return { label, type: launch.type };
}

function lastIssue(server: IMcpServer): string | undefined {
	switch (studioMcpIssue(server)) {
		case 'startupTimeout': return localize('studio.mcp.startupTimeout', '启动超时');
		case 'callTimeout': return localize('studio.mcp.callTimeout', '上次调用超时');
		case 'interaction': return localize('studio.mcp.interaction', '需要确认或登录');
		case 'cancelled': return localize('studio.mcp.cancelled', '已取消');
		case 'denied': return localize('studio.mcp.denied', '授权被拒绝');
		case 'unsupported': return localize('studio.mcp.unsupported', '暂不支持');
		case 'failed': return localize('studio.mcp.failed', '操作失败');
		case 'unavailable': return localize('studio.mcp.unavailable', '连接不可用');
		default: return undefined;
	}
}

function describe(server: IMcpServer, reader: IReader) {
	const enabled = isContributionEnabled(server.enablement.read(reader));
	const state = server.connectionState.read(reader).state;
	const cache = server.cacheState.read(reader);
	const tools = server.tools.read(reader);
	server.connection.read(reader)?.handler.read(reader);
	const issue = lastIssue(server);
	const supported = studioMcpSupported(server);
	const live = supported && enabled && studioMcpLive(server);
	const starting = !issue && (state === McpConnectionState.Kind.Starting || cache === McpServerCacheState.RefreshingFromCached || cache === McpServerCacheState.RefreshingFromUnknown);
	let status: string;
	let icon = Codicon.server;
	if (!enabled) {
		status = localize('studio.mcp.disabled', '已停用');
		icon = Codicon.circleSlash;
	} else if (!supported) {
		status = localize('studio.mcp.unsupported', '暂不支持');
		icon = Codicon.shield;
	} else if (live) {
		status = localize('studio.mcp.live', '已连接 · 实时 · {0} 个工具', tools.length);
		if (issue) { status += ' · ' + issue; }
		icon = issue ? Codicon.warning : Codicon.check;
	} else if (starting) {
		status = localize('studio.mcp.starting', '连接中');
		icon = Codicon.sync;
	} else if (issue || state === McpConnectionState.Kind.Error) {
		status = issue ?? localize('studio.mcp.error', '连接失败');
		icon = Codicon.warning;
	} else if (tools.length || cache === McpServerCacheState.Cached || cache === McpServerCacheState.Outdated) {
		status = localize('studio.mcp.cached', '仅缓存 · 未就绪');
	} else {
		status = localize('studio.mcp.discovered', '已发现 · 未连接');
	}
	return { enabled, status, icon, live, tools, supported, starting };
}

function connectionList(servers: readonly IMcpServer[], { required, invalid }: ReturnType<typeof studioMcpSettings>, reader: IReader, showIds: boolean, discovered: boolean | undefined): View {
	const items: Item[] = [];
	const names = new Map<string, number>();
	const connections = servers.map(server => {
		const definition = server.readDefinitions().read(reader).server;
		const label = displayName(definition?.label ?? server.definition.label) ?? localize('studio.mcp.server', 'MCP 服务器');
		const key = label.toLowerCase();
		names.set(key, (names.get(key) ?? 0) + 1);
		return { server, definition, label, key };
	});
	for (const { server, definition, label, key } of connections) {
		const id = studioMcpId(server);
		const host = executionHost(server, reader);
		const { status, icon } = describe(server, reader);
		const role = required.includes(id) ? localize('studio.mcp.required', '必需') : localize('studio.mcp.optional', '可选');
		const detail = [role, host.label];
		if (showIds || names.get(key) !== 1) { detail.push('#' + id.slice(-6)); }
		items.push({
			id, server, definition, label, description: status, detail: detail.join(' · '),
			iconClass: 'studio-mcp-connection ' + ThemeIcon.asClassName(icon),
		});
	}
	for (const id of required) {
		if (discovered === undefined || items.some(item => item.id === id)) { continue; }
		items.push({
			id, label: localize('studio.mcp.missing', '未发现的连接 · #{0}', id.slice(-6)), iconClass: 'studio-mcp-connection ' + ThemeIcon.asClassName(Codicon.warning),
			description: localize('studio.mcp.required', '必需'), detail: localize('studio.mcp.missingHint', '检查配置，或从本机必需列表移除'),
		});
	}
	items.push({ id: 'add', label: localize('studio.mcp.add', '添加 MCP 连接'), iconClass: ThemeIcon.asClassName(Codicon.add) });
	return {
		title: localize('studio.capabilities.mcp', 'MCP 连接'), busy: discovered === undefined,
		prompt: invalid ? localize('studio.mcp.invalid', '必需列表格式有误，请检查本机设置 ai.mcp.requiredServers。')
			: discovered === false ? localize('studio.mcp.discovery', '部分连接尚未发现，当前仅显示已知配置。') : undefined,
		placeholder: localize('studio.mcp.search', '按连接名称、状态或编号查找'), items,
	};
}

function actions(entry: Item, server: IMcpServer, settings: ReturnType<typeof studioMcpSettings>, advanced: boolean, unique: boolean, reader: IReader): View {
	const host = executionHost(server, reader);
	const { enabled, status, tools, live, supported, starting } = describe(server, reader);
	const required = settings.required.includes(entry.id);
	const items: Item[] = [];
	if (supported && enabled && !starting) {
		const first = !studioMcpIssue(server) && server.cacheState.get() === McpServerCacheState.Unknown && server.connectionState.get().state === McpConnectionState.Kind.Stopped;
		items.push({
			id: 'connect', label: first ? localize('studio.mcp.connectFirst', '连接') : localize('studio.mcp.reconnect', '重新连接'),
			iconClass: ThemeIcon.asClassName(first ? Codicon.plug : Codicon.refresh),
			detail: localize('studio.mcp.connectHint', '按提示完成信任与登录，刷新工具目录'),
		});
	}
	if (live || tools.length) {
		items.push({
			id: 'tools', label: live ? localize('studio.mcp.liveTools', '查看实时工具') : localize('studio.mcp.cachedTools', '查看缓存工具'),
			iconClass: ThemeIcon.asClassName(Codicon.tools), description: String(tools.length),
			detail: live ? localize('studio.mcp.liveHint', '工具调用仍受会话选择与权限规则限制') : localize('studio.mcp.cachedHint', '仅供参考，当前无法调用'),
		});
	}
	if (required || supported && enabled) {
		items.push({
			id: required ? 'optional' : 'required', label: required ? localize('studio.mcp.makeOptional', '设为可选') : localize('studio.mcp.makeRequired', '设为必需'),
			iconClass: ThemeIcon.asClassName(Codicon.shield), description: localize('studio.mcp.scope', '本机 · 所有项目'),
			detail: required ? localize('studio.mcp.optionalHint', '连接不可用时，助手可继续使用其他工具') : localize('studio.mcp.requiredHint', '连接未就绪时，将阻止助手开始任务'),
		});
	}
	if (unique && (enabled || supported)) {
		items.push({
			id: enabled ? 'disable' : 'enable', label: enabled ? localize('studio.mcp.disable', '停用连接') : localize('studio.mcp.enable', '启用连接'),
			iconClass: ThemeIcon.asClassName(enabled ? Codicon.circleSlash : Codicon.plug),
			detail: enabled && required ? localize('studio.mcp.disableRequired', '停用后仍为必需。如需继续任务，请先设为可选') : undefined,
		});
	}
	if (unique && advanced && supported) {
		items.push({ id: 'advanced', label: localize('studio.mcp.advanced', '更多连接设置'), iconClass: ThemeIcon.asClassName(Codicon.settingsGear) });
	}
	const limits = localize('studio.mcp.limits', '启动时限 {0} 秒 · 批准后单次调用 {1} 秒。', settings.startupTimeoutMs / 1000, settings.callTimeoutMs / 1000);
	const boundary = !supported
		? localize('studio.mcp.noSandbox', '未核实隔离，无法启动。')
		: host.type === McpServerTransportType.HTTP
			? localize('studio.mcp.httpBoundary', '调用参数会发送给服务方。连接或设为必需不会授予调用权限。')
			: localize('studio.mcp.stdioBoundary', '启动需核实沙箱。文件和网络访问受宿主限制，调用仍需授权。');
	const timeout = studioMcpIssue(server) === 'callTimeout' ? localize('studio.mcp.timeoutHint', '上次调用超时，服务端可能仍在执行。') : '';
	const conflict = unique ? '' : localize('studio.mcp.conflict', '连接标识重复，暂时无法单独启停。');
	return {
		title: [entry.label, '#' + entry.id.slice(-6), status].join(' · '),
		placeholder: host.label, prompt: limits + boundary + timeout + conflict, items,
	};
}

function toolList(entry: Item, server: IMcpServer, reader: IReader): View {
	const { live, tools } = describe(server, reader);
	const status = live ? localize('studio.mcp.liveCatalog', '实时目录') : localize('studio.mcp.offlineCatalog', '缓存目录 · 当前无法调用');
	return {
		title: [entry.label, status].join(' · '),
		placeholder: tools.length ? localize('studio.mcp.searchTools', '按工具名称查找') : localize('studio.mcp.noTools', '暂无工具'),
		items: tools.map(({ definition }, index) => {
			const name = displayName(definition.name);
			const title = displayName(definition.annotations?.title);
			return {
				id: String(index), label: title || name || localize('studio.mcp.hiddenTool', '工具 {0}', index + 1),
				description: name && title && name !== title ? name : displayName(definition.description),
			};
		}),
	};
}

async function updateRequired(configuration: IConfigurationService, entry: Item, required: boolean): Promise<boolean> {
	const key = 'ai.mcp.requiredServers';
	const setting = configuration.inspect<unknown>(key);
	const local = setting.userLocalValue === undefined ? setting.applicationValue ?? [] : setting.userLocalValue;
	if (setting.policyValue !== undefined || !Array.isArray(local) || !local.every(value => typeof value === 'string')
		|| local.includes(entry.id) === required) { return false; }
	const next = required ? [...local, entry.id] : local.filter(id => id !== entry.id);
	await configuration.updateValue(key, next, ConfigurationTarget.USER_LOCAL);
	return studioMcpSettings(configuration).required.includes(entry.id) === required;
}

export async function manageMcpConnections(accessor: ServicesAccessor): Promise<void> {
	const input = accessor.get(IQuickInputService);
	const commands = accessor.get(ICommandService);
	const configuration = accessor.get(IConfigurationService);
	const notifications = accessor.get(INotificationService);
	const mcp = accessor.get(IMcpService);
	const profiles = accessor.get(IUserDataProfileService);
	const profile = profiles.currentProfile.id;
	const settings = observableFromEvent(configuration.onDidChangeConfiguration, () => studioMcpSettings(configuration));
	const stale = () => notifications.warn(localize('studio.mcp.stale', '连接或本机设置已变化，请重新选择。'));
	// Discovery can involve extension activation. Open immediately and only flag
	// missing requirements once the initial scan finishes or reaches its budget.
	const discovered = observableValue<boolean | undefined>('MCP discovery', undefined);
	void raceTimeout(mcp.activateCollections().then(() => true, () => false), settings.get().startupTimeoutMs)
		.then(done => discovered.set(!!done, undefined));

	let focus: string | undefined;
	while (profiles.currentProfile.id === profile) {
		const entry = await pick(input, (reader, showIds) => connectionList(mcp.servers.read(reader), settings.read(reader), reader, showIds, discovered.read(reader)), false, focus);
		if (!entry) { return; }
		if (profiles.currentProfile.id !== profile) { return stale(); }
		if (entry.id === 'add') {
			await commands.executeCommand(McpCommandIds.AddConfiguration, undefined, { studio: true });
			return;
		}
		focus = entry.id;
		const server = entry.server;
		// Native enablement and advanced commands use just the definition id.
		// Commands bound to a server instance can distinguish collection namespaces.
		const unique = (reader?: IReader) => !mcp.servers.read(reader).some(candidate => candidate !== server && candidate.definition.id === server?.definition.id);
		const current = (reader?: IReader) => {
			if (profiles.currentProfile.id !== profile) { return false; }
			const matching = mcp.servers.read(reader).filter(candidate => studioMcpId(candidate) === entry.id);
			if (!server) { return !matching.length && settings.read(reader).required.includes(entry.id); }
			return matching.length === 1 && matching[0] === server && server.readDefinitions().read(reader).server === entry.definition;
		};
		const guarded = (render: (reader: IReader) => View) => (reader: IReader): View => {
			if (current(reader)) { return render(reader); }
			return {
				title: localize('studio.mcp.changed', '连接已变化'), placeholder: localize('studio.mcp.selectAgain', '请返回列表重新选择'),
				items: [{ id: 'back', label: localize('studio.mcp.back', '返回') }],
			};
		};
		if (!current()) { return stale(); }
		while (true) {
			const action = await pick(input, guarded(reader => server
				? actions(entry, server, settings.read(reader), isStudioAdvancedMode(configuration), unique(reader), reader)
				: {
					title: entry.label, placeholder: localize('studio.mcp.removeHint', '只更改本机要求，保留原有连接配置'),
					items: [{ id: 'optional', label: localize('studio.mcp.removeMissing', '移除必需项'), iconClass: ThemeIcon.asClassName(Codicon.remove) }],
				}), true);
			if (!action) { return; }
			if (action.id === 'back') { break; }
			if (!current()) { return stale(); }
			if (action.id === 'tools' && server) {
				const tool = await pick(input, guarded(reader => toolList(entry, server, reader)), true);
				if (tool?.id !== 'back') { return; }
				if (!current()) { return stale(); }
				continue;
			}
			if (action.id === 'optional' || action.id === 'required') {
				const required = action.id === 'required';
				if (required && (!server || !studioMcpSupported(server) || !isContributionEnabled(server.enablement.get()))) { return stale(); }
				if (!await updateRequired(configuration, entry, required).catch(() => false)) {
					notifications.warn(localize('studio.mcp.managed', '无法更改必需列表，请检查本机设置或管理策略。'));
				} else {
					notifications.info(required ? localize('studio.mcp.requiredSaved', '已在本机设为必需。') : localize('studio.mcp.optionalSaved', '已从本机必需列表移除。'));
				}
				return;
			}
			if (!server || action.id !== 'disable' && !studioMcpSupported(server)) { return stale(); }
			const enabled = isContributionEnabled(server.enablement.get());
			if (action.id === 'disable' || action.id === 'enable') {
				if (!unique() || enabled !== (action.id === 'disable')) { return stale(); }
				mcp.enablementModel.setEnabled(server.definition.id, enabled ? ContributionEnablementState.DisabledProfile : ContributionEnablementState.EnabledProfile);
				if (enabled && !await raceTimeout(disconnectStudioMcp(server).then(() => true, () => false), settings.get().startupTimeoutMs)) {
					notifications.warn(localize('studio.mcp.stopPending', '已停用连接，尚未确认服务停止。'));
				}
			} else if (action.id === 'connect') {
				if (!enabled) { return stale(); }
				const connected = await connectStudioMcp(server, configuration).catch(() => false);
				if (!current()) { return stale(); }
				if (!connected || !studioMcpLive(server)) {
					notifications.warn(lastIssue(server) ?? localize('studio.mcp.error', '连接失败'));
				} else {
					notifications.info(localize('studio.mcp.connected', '已连接 · 实时 · {0} 个工具', server.tools.get().length));
				}
			} else if (action.id === 'advanced' && unique() && isStudioAdvancedMode(configuration)) {
				await commands.executeCommand(McpCommandIds.ServerOptions, server.definition.id);
			}
			return;
		}
	}
}
