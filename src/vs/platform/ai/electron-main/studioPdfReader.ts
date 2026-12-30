/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { session, WebContentsView } from 'electron';
import { readFile } from 'fs/promises';
import { join } from '../../../base/common/path.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { isStudioPdfRange, isStudioPdfResult, maxStudioPdfBytes, maxStudioPdfText, pdfFailure, type StudioPdfResult } from '../common/studioPdf.js';

const active = new Set<number>();
const policy = `default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
const home = '<!doctype html><meta charset="utf-8"><script type="module" src="/reader.mjs"></script>';

/** The parser gets no Node bridge and never sees a file name. Each job gets
 * a new origin in one of two bounded, nonpersistent Chromium partitions.
 * Intercept the entire HTTPS scheme locally before creating the renderer. */
export async function readStudioPdf(env: { appRoot: string }, data: unknown, range: unknown, limit: unknown, signal: AbortSignal): Promise<StudioPdfResult | undefined> {
	if (signal.aborted || !isStudioPdfRange(range) || !(data instanceof Uint8Array)
		|| typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0 || limit > maxStudioPdfText) { return undefined; }
	if (data.byteLength > maxStudioPdfBytes) { return pdfFailure(range, 'size'); }
	const slot = [0, 1].find(index => !active.has(index));
	if (slot === undefined) { return pdfFailure(range, 'limit'); }
	const partition = session.fromPartition('studio-pdf-' + slot, { cache: false });
	const origin = 'https://' + generateUuid() + '.invalid';
	const assets = join(env.appRoot, 'node_modules', 'pdfjs-dist');
	const respond = (body: BodyInit, type: string) => new Response(body, { headers: {
		'Content-Type': type, 'Content-Security-Policy': policy, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
	} });
	active.add(slot);
	let view: WebContentsView | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let cancel: (() => void) | undefined;
	const denyDownload = (event: Electron.Event) => event.preventDefault();
	try {
		partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
		partition.setPermissionCheckHandler(() => false);
		partition.on('will-download', denyDownload);
		partition.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith(origin + '/') }));
		partition.protocol.handle('https', async request => {
			const url = new URL(request.url);
			if (request.method !== 'GET' || url.origin !== origin || signal.aborted) { return Response.error(); }
			const file = url.pathname.substring(1);
			if (!file) { return respond(home, 'text/html'); }
			if (file === 'document') { return respond(data.slice().buffer, 'application/octet-stream'); }
			if (file === 'selection') { return respond(JSON.stringify({ range, limit }), 'application/json'); }
			if (file === 'reader.mjs') {
				return respond(await readFile(join(env.appRoot, 'resources', 'ai-studio', 'pdfReader.mjs'), 'utf8'), 'text/javascript');
			}
			if (/^build\/pdf(?:\.worker)?\.min\.mjs$/.test(file)) {
				// Our Electron version needs the polyfills in the legacy build.
				return respond(await readFile(join(assets, 'legacy', file), 'utf8'), 'text/javascript');
			}
			if (/^(?:cmaps\/[\w-]+\.bcmap|standard_fonts\/[\w-]+\.(?:ttf|pfb))$/.test(file)) {
				return respond(Uint8Array.from(await readFile(join(assets, file))), 'application/octet-stream');
			}
			return Response.error();
		});
		view = new WebContentsView({ webPreferences: {
			session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false,
			webSecurity: true, webviewTag: false, plugins: false, devTools: false, backgroundThrottling: false,
		} });
		const contents = view.webContents;
		contents.setWindowOpenHandler(() => ({ action: 'deny' }));
		contents.on('will-navigate', event => event.preventDefault());
		const interrupted = new Promise<StudioPdfResult | undefined>(resolve => {
			cancel = () => resolve(undefined);
			signal.addEventListener('abort', cancel, { once: true });
			timer = setTimeout(() => resolve(pdfFailure(range, 'timeout')), 10000);
			contents.once('render-process-gone', () => resolve(pdfFailure(range, 'invalid')));
		});
		const parse = async () => {
			await contents.loadURL(origin + '/');
			const result: unknown = await contents.executeJavaScript('globalThis.studioPdfResult');
			return isStudioPdfResult(result, range, limit) ? result : pdfFailure(range, 'unavailable');
		};
		return await Promise.race([parse(), interrupted]);
	} catch {
		return pdfFailure(range, 'unavailable');
	} finally {
		if (timer) { clearTimeout(timer); }
		if (cancel) { signal.removeEventListener('abort', cancel); }
		if (view && !view.webContents.isDestroyed()) { view.webContents.close({ waitForBeforeUnload: false }); }
		partition.protocol.unhandle('https');
		partition.webRequest.onBeforeRequest(null);
		partition.removeListener('will-download', denyDownload);
		active.delete(slot);
	}
}
