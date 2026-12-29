/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError, timeout } from '../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../base/common/cancellation.js';
import { match } from '../../../base/common/glob.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { dirname, isEqual, isEqualOrParent, relativePath } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { IFileService } from '../../files/common/files.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../workspace/common/workspace.js';
import type { FileContext } from '../common/aiTypes.js';
import { isSensitiveFile } from '../common/sensitiveFiles.js';
import { IAIModelService } from './aiModelService.js';
import { getIndexOptions } from './indexOptions.js';

export const IAICompletionService = createDecorator<IAICompletionService>('aiCompletionService');

export interface IAICompletionService {
	readonly _serviceBrand: undefined;
	provideInlineCompletion(prefix: string, suffix: string, fileContext: FileContext, token?: CancellationToken): Promise<{ text: string } | null>;
	cancelCurrentCompletion(): void;
}

/** Only an explicit, local opt-in permits automatic submission of unsaved text. */
export function isAICompletionEnabled(configuration: IConfigurationService): boolean {
	const setting = configuration.inspect<boolean>('ai.completion.enabled');
	return setting.userLocalValue === true && setting.policyValue !== false;
}

export class AICompletionService extends Disposable implements IAICompletionService {
	declare readonly _serviceBrand: undefined;
	private pending?: CancellationTokenSource;

	constructor(
		@IAIModelService private readonly model: IAIModelService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IFileService private readonly files: IFileService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
	) {
		super();
		this._register(configuration.onDidChangeConfiguration(event => {
			if (['ai', 'files.exclude', 'search.exclude'].some(key => event.affectsConfiguration(key))) { this.cancelCurrentCompletion(); }
		}));
		this._register(model.onDidChangeConnectionState(() => this.cancelCurrentCompletion()));
	}

	async provideInlineCompletion(prefix: string, suffix: string, fileContext: FileContext, token = CancellationToken.None): Promise<{ text: string } | null> {
		if (token.isCancellationRequested || !isAICompletionEnabled(this.configuration) || this.model.connectionState !== 'configured') { return null; }
		this.cancelCurrentCompletion();
		const request = this.pending = new CancellationTokenSource(token);
		try {
			const delay = this.configuration.inspect<number>('ai.completion.delay').userLocalValue;
			await timeout(typeof delay === 'number' && Number.isFinite(delay) ? Math.min(2000, Math.max(50, delay)) : 150, request.token);
			if (request.token.isCancellationRequested) { return null; }
			// The file system is used only for path checks. The text is always the
			// editor's bounded snapshot, including unsaved changes.
			if (fileContext.filePath && !await this.allowed(URI.file(fileContext.filePath), request.token)) { return null; }
			if (request.token.isCancellationRequested || !isAICompletionEnabled(this.configuration)) { return null; }

			const result = await new Promise<string | undefined>((resolve, reject) => {
				const stream = this.model.streamCompletion(prefix, suffix, {
					...fileContext, filePath: '', content: '',
				}, { maxTokens: 256, temperature: 0, stopSequences: ['\n\n'] }, {
					onToken: () => { /* Only complete replies may appear as suggestions. */ },
					onDone: resolve,
					onError: reject,
				});
				const cancel = () => { resolve(undefined); stream.abort(); };
				if (request.token.isCancellationRequested) { cancel(); }
				else { request.token.onCancellationRequested(cancel); }
			});
			return result?.trim() && !request.token.isCancellationRequested && isAICompletionEnabled(this.configuration) ? { text: result } : null;
		} catch {
			// Neither provider failures nor local paths should appear in a typing log.
			return null;
		} finally {
			if (this.pending === request) { this.pending = undefined; }
			request.dispose();
		}
	}

	private async allowed(resource: URI, token: CancellationToken): Promise<boolean> {
		const local = (uri: URI) => uri.scheme === 'file' && !uri.authority && !uri.query && !uri.fragment
			&& !uri.path.startsWith('//') && !uri.path.split('/').includes('..') && !isSensitiveFile(uri.fsPath);
		if (!local(resource)) { return false; }
		const folder = this.workspace.getWorkspaceFolder(resource);
		if (!folder && this.workspace.getWorkspace().folders.length) { return false; }
		const root = folder?.uri ?? dirname(resource);
		if (!local(root)) { return false; }
		const { exclude } = getIndexOptions(this.configuration, root.fsPath);
		// A workspace may add more exclusions but cannot undo local privacy choices.
		const user = this.configuration.inspect<unknown>('ai.index.exclude').userLocalValue;
		if (Array.isArray(user)) { exclude.push(...user.filter(pattern => typeof pattern === 'string' && pattern)); }
		for (const key of ['files.exclude', 'search.exclude']) {
			const entries = this.configuration.inspect<Record<string, unknown>>(key).userLocalValue;
			for (const [pattern, value] of Object.entries(entries ?? {})) {
				if (value === true) { exclude.push(pattern, pattern + '/**'); }
			}
		}
		const included = (base: URI, file: URI) => {
			const path = relativePath(base, file);
			return !!path && isEqualOrParent(file, base) && !exclude.some(pattern => match(pattern, path));
		};
		if (!included(root, resource)) { return false; }
		const canonical = await raceCancellationError(this.files.realpath(resource), token);
		if (!canonical || !local(canonical) || token.isCancellationRequested) { return false; }
		if (isEqual(canonical, resource)) { return true; }
		// The workspace root itself can be a symlink (for example, /tmp on macOS).
		const physicalRoot = await raceCancellationError(this.files.realpath(root), token);
		return !!physicalRoot && local(physicalRoot) && included(physicalRoot, canonical);
	}

	cancelCurrentCompletion(): void {
		this.pending?.cancel();
	}

	override dispose(): void {
		this.cancelCurrentCompletion();
		super.dispose();
	}
}
