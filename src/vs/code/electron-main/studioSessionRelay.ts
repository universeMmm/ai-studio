/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IpcMainEvent, IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron';
import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import { Schemas, VSCODE_AUTHORITY } from '../../base/common/network.js';
import { posix } from '../../base/common/path.js';
import { generateUuid } from '../../base/common/uuid.js';
import { validatedIpcMain } from '../../base/parts/ipc/electron-main/ipcMain.js';
import type { IUserDataProfilesMainService } from '../../platform/userDataProfile/electron-main/userDataProfile.js';
import type { ICodeWindow } from '../../platform/window/electron-main/window.js';
import type { IWindowsMainService } from '../../platform/windows/electron-main/windows.js';
import { isSingleFolderWorkspaceIdentifier, WORKSPACE_SUFFIX } from '../../platform/workspace/common/workspace.js';
import { delegationAnswer, delegationOperation, type DelegationOperation } from './studioPeerProtocol.js';

type Operation = { kind: 'workspaces' } | { kind: 'list'; workspace: string } | { kind: 'read'; workspace: string; session: string } | DelegationOperation;
interface Peer {
	readonly window: ICodeWindow;
	readonly contents: WebContents;
	readonly frame: WebFrameMain;
	readonly profile: string;
	readonly id: string;
	readonly name: string;
}
interface Route {
	readonly source: Peer;
	readonly client: Peer;
	readonly session?: string;
}
interface Pending extends Route {
	readonly delegation?: DelegationOperation['kind'];
	readonly expires: number;
	readonly finish: (payload?: unknown) => void;
}

const timeoutMs = 10_000;
const maxPending = 64;
const maxSubscriptions = 2048;

function validSession(id: unknown): id is string {
	return typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id);
}

function operation(value: unknown): Operation | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) { return undefined; }
	const keys = Object.keys(value);
	const { kind, workspace, session } = value as Record<string, unknown>;
	if (!keys.includes('kind')) { return undefined; }
	if (kind === 'workspaces' && keys.length === 1) { return { kind }; }
	if (!keys.includes('workspace') || typeof workspace !== 'string' || !workspace || workspace.length > 256) { return undefined; }
	if (kind === 'list' && keys.length === 2) { return { kind, workspace }; }
	if (kind === 'read' && keys.length === 3 && keys.includes('session') && validSession(session)) { return { kind, workspace, session }; }
	return delegationOperation(value as Record<string, unknown>, workspace);
}

function endpoint(window: ICodeWindow): Peer | undefined {
	try {
		const workspace = window.openedWorkspace;
		if (!workspace?.id || !window.isReady || window.remoteAuthority || !window.win || window.win.isDestroyed()) { return undefined; }
		const folder = isSingleFolderWorkspaceIdentifier(workspace);
		const uri = folder ? workspace.uri : workspace.configPath;
		if (uri.scheme !== Schemas.file || uri.authority || uri.query || uri.fragment) { return undefined; }
		const profile = window.profile?.id;
		const contents = window.win.webContents;
		if (!profile || contents.isDestroyed() || contents.isLoadingMainFrame()) { return undefined; }
		const frame = contents.mainFrame;
		if (frame.isDestroyed() || frame.detached || frame.parent !== null || !frame.url.startsWith(Schemas.vscodeFileResource + '://' + VSCODE_AUTHORITY + '/')) { return undefined; }
		const name = posix.basename(uri.path, folder ? undefined : WORKSPACE_SUFFIX).replace(/[\\/\p{Cc}\p{Bidi_Control}]/gu, '').trim();
		return { window, contents, frame, profile, id: workspace.id, name: name || workspace.id.slice(0, 8) };
	} catch {
		// A native window or frame may already be gone when its event arrives.
		return undefined;
	}
}

function same(a: Peer, b: Peer | undefined): boolean {
	return !!b && a.window === b.window && a.contents === b.contents && a.frame === b.frame && a.profile === b.profile && a.id === b.id;
}

function notify(client: Peer, workspace: string, session?: string): void {
	try { client.frame.send('vscode:ai-studio:sessionGone', workspace, session); }
	catch { /* Never reroute to a replacement document. */ }
}

/** A renderer owns its session store. Keep only in-flight routes and the
 * identities needed to invalidate a requested session, never its contents. */
export class StudioSessionRelay extends Disposable {
	private readonly pending = new Map<string, Pending>();
	private readonly subscriptions = new Map<string, Route>();
	private readonly clientIds = new WeakMap<WebFrameMain, { peer: Peer; id: string }>();
	private readonly observed = this._register(new DisposableMap<ICodeWindow, DisposableStore>());

	constructor(private readonly windows: IWindowsMainService, profiles: IUserDataProfilesMainService) {
		super();
		validatedIpcMain.handle('vscode:ai-studio:sessions', async (event, request: unknown) => this.request(event, request));
		validatedIpcMain.on('vscode:ai-studio:sessionAnswer', this.answer);
		validatedIpcMain.on('vscode:ai-studio:sessionDeleted', this.deleted);
		this._register(toDisposable(() => {
			validatedIpcMain.removeHandler('vscode:ai-studio:sessions');
			validatedIpcMain.removeListener('vscode:ai-studio:sessionAnswer', this.answer);
			validatedIpcMain.removeListener('vscode:ai-studio:sessionDeleted', this.deleted);
			for (const request of this.pending.values()) { request.finish(); }
			this.subscriptions.clear();
		}));
		// Entering a workspace or changing a profile need not replace WebContents.
		this._register(windows.onDidSignalReadyWindow(() => this.refresh()));
		this._register(profiles.onDidChangeProfiles(() => this.refresh()));
		this._register(profiles.onDidResetWorkspaces(() => this.refresh()));
	}

	private observe({ window, contents, frame }: Peer): void {
		if (this.observed.has(window)) { return; }
		const store = new DisposableStore();
		this.observed.set(window, store);
		const invalidate = () => {
			this.clientIds.delete(frame);
			this.observed.deleteAndDispose(window);
			this.refresh(window);
		};
		const navigating = (details: { isMainFrame: boolean }) => { if (details.isMainFrame) { invalidate(); } };
		store.add(window.onWillLoad(invalidate));
		store.add(window.onDidClose(invalidate));
		store.add(window.onDidDestroy(invalidate));
		contents.on('destroyed', invalidate);
		contents.on('render-process-gone', invalidate);
		contents.on('did-start-navigation', navigating);
		store.add(toDisposable(() => {
			contents.removeListener('destroyed', invalidate);
			contents.removeListener('render-process-gone', invalidate);
			contents.removeListener('did-start-navigation', navigating);
		}));
	}

	/** Reject ambiguous IDs on either end. The sender must still be the same
	 * live frame even when another window immediately opens the same project. */
	private refresh(exclude?: ICodeWindow): Map<string, Peer> {
		const peers = new Map<string, Peer>();
		const seen = new Set<string>();
		for (const window of this.windows.getWindows()) {
			const id = window.openedWorkspace?.id;
			if (!id || window === exclude) { continue; }
			if (seen.has(id)) { peers.delete(id); continue; }
			seen.add(id);
			const peer = endpoint(window);
			if (peer) { peers.set(id, peer); }
		}
		const active = (peer: Peer) => same(peer, peers.get(peer.id));
		for (const request of this.pending.values()) {
			if (!active(request.source) || !active(request.client)) { request.finish(); }
		}
		const notified = new Set<string>();
		for (const [key, { source, client }] of this.subscriptions) {
			if (!active(client)) {
				this.subscriptions.delete(key);
				continue;
			}
			if (active(source)) { continue; }
			this.subscriptions.delete(key);
			const pair = client.id + ':' + source.id;
			if (!notified.has(pair)) {
				notified.add(pair);
				notify(client, source.id);
			}
		}
		return peers;
	}

	private sender(event: IpcMainInvokeEvent | IpcMainEvent, peers: Map<string, Peer>): Peer | undefined {
		if (event.sender.isDestroyed() || !event.senderFrame) { return undefined; }
		const window = this.windows.getWindowByWebContents(event.sender);
		const id = window?.openedWorkspace?.id;
		const peer = id ? peers.get(id) : undefined;
		return peer && peer.window === window && peer.contents === event.sender && peer.frame === event.senderFrame ? peer : undefined;
	}

	private identify(client: Peer): { id: string; name: string } {
		const previous = this.clientIds.get(client.frame);
		const id = previous && same(previous.peer, client) ? previous.id : generateUuid();
		this.clientIds.set(client.frame, { peer: client, id });
		return { id, name: client.name.slice(0, 80) };
	}

	private request(event: IpcMainInvokeEvent, value: unknown): unknown {
		const query = operation(value);
		if (!query) { return undefined; }
		const peers = this.refresh();
		const client = this.sender(event, peers);
		if (!client) { return undefined; }
		const accessible = (peer: Peer) => peer.profile === client.profile && peer.id !== client.id;
		if (query.kind === 'workspaces') {
			return Array.from(peers.values()).filter(accessible).map(({ id, name }) => ({ id, name }));
		}
		// A user must initiate each offer or message in the foreground. The
		// recipient checks the original sender's live frame and trust again
		// after confirmation, by which time the focus has moved.
		const outbound = query.kind === 'delegations' || query.kind === 'delegationMessage';
		if (outbound && !client.window.win?.isFocused()) { return undefined; }
		const source = query.kind === 'delegationSource' ? Array.from(peers.values()).find(peer => {
			const token = this.clientIds.get(peer.frame);
			return token && token.id === query.workspace && same(token.peer, peer);
		}) : peers.get(query.workspace);
		if (!source || !accessible(source) || this.pending.size >= maxPending) { return undefined; }
		const session = query.kind === 'read' ? query.session : undefined;
		const key = session && JSON.stringify([client.contents.id, source.contents.id, session]);
		if (key && !this.subscriptions.has(key) && this.subscriptions.size >= maxSubscriptions) { return undefined; }
		this.observe(client);
		this.observe(source);
		return new Promise<unknown>(resolve => {
			const nonce = generateUuid();
			const timer = setTimeout(() => finish(), timeoutMs);
			const finish = (payload?: unknown) => {
				clearTimeout(timer);
				this.pending.delete(nonce);
				resolve(payload);
			};
			const delegation = query.kind === 'read' || query.kind === 'list' ? undefined : query.kind;
			this.pending.set(nonce, { client, source, session, delegation, expires: performance.now() + timeoutMs, finish });
			try {
				const request = outbound ? { ...query, client: this.identify(client) }
					: query.kind === 'delegationSource' ? { kind: query.kind, workspace: source.id } : query;
				source.frame.send('vscode:ai-studio:sessionQuery', nonce, request);
				if (key) { this.subscriptions.set(key, { client, source, session }); }
			} catch { finish(); }
		});
	}

	private readonly answer = (event: IpcMainEvent, nonce: unknown, payload: unknown) => {
		if (typeof nonce !== 'string') { return; }
		const waiting = this.pending.get(nonce);
		if (!waiting || waiting.source.contents !== event.sender || waiting.source.frame !== event.senderFrame) { return; }
		this.refresh();
		if (this.pending.get(nonce) === waiting) {
			const result = waiting.delegation ? delegationAnswer(waiting.delegation, payload) : payload;
			waiting.finish(performance.now() < waiting.expires ? result : undefined);
		}
	};

	private readonly deleted = (event: IpcMainEvent, session: unknown) => {
		if (!validSession(session)) { return; }
		const source = this.sender(event, this.refresh());
		if (!source) { return; }
		for (const request of this.pending.values()) {
			if (same(source, request.source) && request.session === session) { request.finish(); }
		}
		for (const [key, route] of this.subscriptions) {
			if (same(source, route.source) && route.session === session) {
				this.subscriptions.delete(key);
				notify(route.client, source.id, session);
			}
		}
	};
}
