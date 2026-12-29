/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import { renderAsPlaintext } from '../../../../base/browser/markdownRenderer.js';
import { raceCancellationError } from '../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Emitter } from '../../../../base/common/event.js';
import { escapeIcons } from '../../../../base/common/iconLabels.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid, isUUID } from '../../../../base/common/uuid.js';
import { localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IAIAgentService } from '../../../../platform/ai/browser/aiAgentService.js';
import { getAIStudioEventIpc, type AIStudioEventIpc } from '../../../../platform/ai/common/desktopIpc.js';
import { SessionBatchError } from '../../../../platform/ai/common/sessionBatch.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { IChatWidgetService } from '../../chat/browser/chat.js';
import { decodePeerMessages, exportPeerMessages, isPeerSession, listExcerptSessions, peerSession, type StudioPeerSessions } from '../../chat/common/attachments/studioSessionExcerpt.js';
import { StudioSessionGrants } from '../../chat/common/attachments/studioSessionGrants.js';
import { IChatService } from '../../chat/common/chatService/chatService.js';
import { LocalChatSessionUri } from '../../chat/common/model/chatUri.js';
import { StudioPeerDelegations, type LocalDelegate, type PeerDelegate } from './studioPeerDelegations.js';

const relay = 'vscode:ai-studio:sessions';
const query = 'vscode:ai-studio:sessionQuery';
const answer = 'vscode:ai-studio:sessionAnswer';
const gone = 'vscode:ai-studio:sessionGone';
const deleted = 'vscode:ai-studio:sessionDeleted';

function display(value: unknown, limit: number): string {
	return typeof value === 'string' ? value.replace(/[\r\n\t\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, limit) : '';
}

/** Live peer windows only. No file lookup, provider resolution or persisted message cache. */
export class StudioSessionBridge extends Disposable implements StudioPeerSessions {
	private readonly invalidated = this._register(new Emitter<readonly URI[]>());
	readonly onDidInvalidate = this.invalidated.event;
	private readonly grants: StudioSessionGrants;
	private readonly watched = new Map<string, URI>();
	private readonly unavailable = new Set<string>();
	private readonly lifetime = new CancellationTokenSource();
	private readonly ipc: AIStudioEventIpc | undefined;
	private readonly generation = new Map<string, number>();
	private readonly delegations?: StudioPeerDelegations;

	constructor(
		@IChatService private readonly chat: IChatService,
		@IWorkspaceContextService private readonly context: IWorkspaceContextService,
		@IStorageService storage: IStorageService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IAIAgentService private readonly agent: IAIAgentService,
		@IChatWidgetService private readonly widgets: IChatWidgetService,
		@IHostService private readonly host: IHostService,
		@IQuickInputService private readonly quick: IQuickInputService,
		@IDialogService private readonly dialogs: IDialogService,
		@INotificationService private readonly notices: INotificationService,
	) {
		super();
		this.grants = new StudioSessionGrants(storage, () => this.workspace());
		const ipc = this.ipc = getAIStudioEventIpc();
		this._register(toDisposable(() => this.lifetime.dispose(true)));
		if (!ipc || !chat.registerStudioPeers) { return; }
		this._register(chat.registerStudioPeers(this));
		this.delegations = new StudioPeerDelegations(
			() => this.activeDelegates(),
			async client => await ipc.invoke(relay, { kind: 'delegationSource', workspace: client }).catch(() => false) === true,
			(client, name, text, live) => this.confirmMessage(client, name, text, live),
			(target, text, messageId) => this.agent.messageDelegation(target.sessionId, target.requestId, target.id, text, messageId),
		);
		const send = () => this.messagePeer(ipc);
		this._register(registerAction2(class extends Action2 {
			constructor() { super({ id: 'aiStudio.messagePeerDelegation', title: localize2('studio.peer.message', '向其他窗口的子任务发消息'), f1: true }); }
			run(): Promise<boolean> { return send(); }
		}));
		const listener = (_event: unknown, nonce: unknown, operation: unknown) => {
			if (typeof nonce !== 'string') { return; }
			const origin = this.workspace();
			void this.serve(operation).catch(error => error instanceof SessionBatchError ? { tooLarge: true } : undefined).then(payload => {
				if (!this._store.isDisposed && this.workspace() === origin) { ipc.send(answer, nonce, payload); }
			});
		};
		const revoke = (_event: unknown, workspace: unknown, session: unknown) => {
			if (typeof workspace !== 'string' || !this.other(workspace)) { return; }
			if (session === undefined) {
				this.generation.set(workspace, (this.generation.get(workspace) ?? 0) + 1);
				const resources = [...this.watched.values()].filter(r => r.authority === workspace);
				for (const resource of resources) { this.unavailable.add(resource.toString()); }
				this.invalidated.fire(resources);
			} else if (typeof session === 'string') {
				const resource = peerSession(workspace, session);
				if (resource && this.watched.has(resource.toString())) { this.onDeletion(resource); }
			}
		};
		ipc.on(query, listener);
		ipc.on(gone, revoke);
		this._register(toDisposable(() => { ipc.removeListener(query, listener); ipc.removeListener(gone, revoke); }));
		this._register(chat.onDidDisposeSession(event => {
			for (const uri of event.sessionResources) {
				if (uri.scheme === LocalChatSessionUri.scheme && chat.isLocalSessionDeleted?.(uri)) { ipc.send(deleted, uri.path.slice(1)); }
			}
		}));
	}

	private workspace(): string { return this.context.getWorkspace().id; }
	private other(id: string): boolean { return /^[a-f0-9]{32}$/.test(id) && id !== this.workspace(); }

	private activeDelegates(): LocalDelegate[] {
		const execution = this.agent.execution;
		const resource = this.widgets.lastFocusedWidget?.viewModel?.sessionResource;
		if (this._store.isDisposed || !this.trust.isWorkspaceTrusted() || execution?.state !== 'running' || execution.readOnly || this.agent.status !== 'running'
			|| !execution.sessionId || !execution.requestId || !resource || resource.toString() !== execution.sessionId || this.chat.isLocalSessionDeleted?.(resource)) { return []; }
		const request = this.chat.getSession(resource)?.getRequests().find(row => row.id === execution.requestId);
		if (!request || request.shouldBeRemovedOnSend || request.shouldBeBlocked.get() || request.response?.shouldBeBlocked.get() || request.response?.isComplete) { return []; }
		const { sessionId, requestId } = execution;
		return this.agent.delegations.filter(row => row.sessionId === sessionId && row.requestId === requestId && row.status === 'running')
			.map(({ id, name, type }) => ({ id, type, name: /^[\p{L}\p{N}_ .-]{1,64}$/u.test(name) && !isUUID(name) ? name.trim() : type, sessionId, requestId, executionId: execution.id }));
	}

	private async confirmMessage(client: string, name: string, text: string, live: () => boolean): Promise<boolean> {
		const watches = new DisposableStore();
		const cancel = new CancellationTokenSource(this.lifetime.token);
		const refresh = () => { if (!live()) { cancel.cancel(); } };
		try {
			watches.add(this.agent.onDidChangeDelegations(refresh));
			watches.add(this.agent.onDidChangeExecution(refresh));
			watches.add(this.trust.onDidChangeTrust(refresh));
			watches.add(this.widgets.onDidChangeFocusedSession(refresh));
			watches.add(this.chat.onDidDisposeSession(refresh));
			const decision = await this.dialogs.confirm({
				custom: true, token: cancel.token, type: 'question', message: '允许「' + client + '」向「' + name + '」发送消息？',
				detail: text, primaryButton: '允许发送', cancelButton: '拒绝',
			});
			return decision.confirmed && !cancel.token.isCancellationRequested && this.host.hasFocus;
		} finally {
			watches.dispose();
			cancel.dispose();
		}
	}

	private async messagePeer(ipc: AIStudioEventIpc): Promise<boolean> {
		const origin = this.workspace();
		const ready = () => !this._store.isDisposed && this.workspace() === origin && this.host.hasFocus && this.trust.isWorkspaceTrusted();
		if (!ready()) { this.notices.warn('请在受信任的项目窗口中发送消息。'); return false; }
		const projects = await this.workspaces();
		if (!ready()) { return false; }
		if (!projects.length) { this.notices.info('请在另一个窗口打开目标项目。'); return false; }
		const project = await this.quick.pick(projects.map(item => ({ label: escapeIcons(item.name), id: item.id })), { title: '选择目标项目' });
		if (!project || !ready()) { return false; }
		const workspace = project.id;
		const targets = await ipc.invoke<PeerDelegate[]>(relay, { kind: 'delegations', workspace }).catch(() => undefined);
		if (!ready()) { return false; }
		if (!Array.isArray(targets) || !targets.length) { this.notices.info('目标项目暂无可接收消息的子任务。'); return false; }
		const target = await this.quick.pick(targets.map(item => ({
			label: escapeIcons(item.name), id: item.id, description: item.type + ' · ' + item.id.slice(0, 8),
		})), { title: '选择正在运行的子任务' });
		if (!target || !ready()) { return false; }
		const text = await this.quick.input({
			title: '向「' + target.label + '」发消息', placeHolder: '对方确认后，只发送给这个子任务',
			validateInput: async value => !value.trim() ? '请输入消息。' : value.length > 4096 ? '消息请控制在 4096 个字符内。' : undefined,
		});
		if (!text?.trim()) { return false; }
		const packet = { kind: 'delegationMessage', workspace, id: target.id, messageId: generateUuid(), text };
		while (ready()) {
			const result = await ipc.invoke(relay, packet).catch(() => undefined);
			if (this._store.isDisposed || this.workspace() !== origin) { return false; }
			if (result === 'delivered') { this.notices.info('消息已送达「' + target.label + '」。'); return true; }
			if (result === 'declined') { this.notices.info('对方拒绝了这条消息。'); return false; }
			if (result === 'unavailable') { this.notices.warn('子任务已不可用或消息权限已变化。'); return false; }
			const retry = await this.dialogs.confirm({
				custom: true, token: this.lifetime.token, type: 'question', message: '未收到发送回执',
				detail: '对方可能还在确认。重新发送会沿用原消息标识，取消重试不会撤回原消息。',
				primaryButton: '重新发送', cancelButton: '取消',
			});
			if (!retry.confirmed) { break; }
		}
		return false;
	}

	private onDeletion(resource: URI): void {
		if (this.isDeleted(resource)) { return; }
		this.grants.markDeleted(resource);
		this.unavailable.delete(resource.toString());
		this.invalidated.fire([resource]);
	}

	private async serve(input: unknown) {
		if (!input || typeof input !== 'object' || Array.isArray(input)) { return undefined; }
		const operation = input as Record<string, unknown>;
		if (operation.workspace !== this.workspace()) { return undefined; }
		if (operation.kind === 'delegationSource') { return this.trust.isWorkspaceTrusted(); }
		if (operation.kind === 'delegations' || operation.kind === 'delegationMessage') {
			if (!this.trust.isWorkspaceTrusted()) { return operation.kind === 'delegations' ? [] : 'unavailable'; }
			return this.delegations?.serve(operation);
		}
		const source = { chat: this.chat, current: URI.from({ scheme: 'ai-studio-peer-request' }), plainText: renderAsPlaintext };
		if (operation.kind === 'list') {
			return (await listExcerptSessions(source)).slice(0, 1024).map(item => ({
				session: item.sessionResource.path.slice(1), title: display(item.title, 200), lastMessageDate: item.lastMessageDate
			})).filter(item => item.title && item.lastMessageDate > 0);
		}
		if (operation.kind !== 'read' || typeof operation.session !== 'string'
			|| !peerSession(this.workspace(), operation.session)) { return undefined; }
		const resource = URI.from({ scheme: LocalChatSessionUri.scheme, authority: 'local', path: '/' + operation.session });
		const id = LocalChatSessionUri.parseLocalSessionId(resource);
		if (!id || LocalChatSessionUri.forSession(id).toString() !== resource.toString()) { return undefined; }
		const result = await exportPeerMessages(source, resource, this.lifetime.token);
		return this.chat.isLocalSessionDeleted?.(resource) ? { deleted: true } : result;
	}

	async workspaces() {
		const items = await this.ipc?.invoke(relay, { kind: 'workspaces' }).catch(() => undefined);
		if (!Array.isArray(items)) { return []; }
		return items.flatMap(item => {
			const name = display(item?.name, 80);
			return name && typeof item?.id === 'string' && this.other(item.id) ? [{ id: String(item.id), name }] : [];
		});
	}

	async list(workspace: string) {
		if (!this.other(workspace)) { return []; }
		const items = await this.ipc?.invoke(relay, { kind: 'list', workspace }).catch(() => undefined);
		if (!Array.isArray(items) || items.length > 1024) { return []; }
		return items.flatMap(item => {
			const title = display(item?.title, 200);
			const sessionResource = typeof item?.session === 'string' && peerSession(workspace, item.session);
			return sessionResource && title && Number.isFinite(item.lastMessageDate) && !this.isDeleted(sessionResource)
				? [{ sessionResource, title, lastMessageDate: Number(item.lastMessageDate) }] : [];
		});
	}

	async read(resource: URI, token: CancellationToken) {
		if (!this.ipc || !isPeerSession(resource) || !this.other(resource.authority) || token.isCancellationRequested || this.isDeleted(resource)) { return undefined; }
		const key = resource.toString();
		if (!this.watched.has(key) && this.watched.size >= 2048) { throw new SessionBatchError('size'); }
		this.watched.set(key, resource);
		const origin = this.workspace();
		const workspace = resource.authority;
		const generation = this.generation.get(workspace);
		const payload = await raceCancellationError(this.ipc.invoke(relay, { kind: 'read', workspace, session: resource.path.slice(1) }).catch(() => undefined), token);
		if (this._store.isDisposed || this.workspace() !== origin || this.generation.get(workspace) !== generation || this.isDeleted(resource)) { return undefined; }
		if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
			const state = payload as Record<string, unknown>;
			if (state.deleted === true) { this.onDeletion(resource); return undefined; }
			if (state.tooLarge === true) { throw new SessionBatchError('size'); }
		}
		if (!payload) { this.unavailable.add(key); return undefined; }
		const messages = decodePeerMessages(workspace, payload);
		this.unavailable.delete(key);
		return messages;
	}

	isUnavailable(resource: URI): boolean { return this.unavailable.has(resource.toString()); }
	allow(resource: URI, id: string): void { this.grants.allow(resource, id); }
	includes(resource: URI, id: string): boolean { return this.grants.includes(resource, id); }
	isDeleted(resource: URI): boolean { return this.grants.isDeleted(resource); }
	sourceDigest(resource: URI): string | undefined {
		// A nested reference may have been read through its parent without
		// granting permission to read it independently.
		return this.watched.has(resource.toString()) ? this.grants.sourceDigest(resource) : undefined;
	}
	hasDeletedSource(digests: readonly string[]): boolean { return this.grants.hasDeletedSource(digests); }
}
