/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../base/common/uri.js';
import { getEmptyExpression, parse, type IExpression, type ParsedExpression } from '../../../base/common/glob.js';
import { isAbsolute, join } from '../../../base/common/path.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { getUserAIConfiguration } from '../common/aiSecurityConfiguration.js';
import { indexSpaceKey, readIndexEmbeddingRoutes, type IndexEmbeddingRoute } from '../common/indexEmbedding.js';
import { SENSITIVE_FILE_GLOBS } from '../common/sensitiveFiles.js';

export interface IndexOptions {
	maxFiles: number;
	worker?: boolean;
	syntaxChunks?: boolean;
	maxMemoryMB: number;
	batchSize: number;
	requestInterval: number;
	include: string[];
	exclude: string[];
	siblingExclude?: ParsedExpression;
	embeddingKey: string;
	legacyEmbeddingKey?: string;
	embeddingRoutes?: ReadonlyMap<string, IndexEmbeddingRoute | null>;
}

export function getIndexOptions(configuration: IConfigurationService, workspace: string | URI): IndexOptions {
	const resource = typeof workspace === 'string' ? URI.file(workspace) : workspace;
	const root = typeof workspace === 'string' ? workspace : workspace.path;
	const number = (key: string, fallback: number, min: number, max: number) => {
		const value = configuration.getValue<number>(key, { resource });
		return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback;
	};
	const patterns = (key: string, fallback: string[]) => {
		const value = configuration.getValue<unknown>(key, { resource });
		return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : fallback;
	};
	const exclude = ['**/node_modules/**', '**/.ai-studio/**', ...SENSITIVE_FILE_GLOBS.map(pattern => `**/${pattern}/**`), ...SENSITIVE_FILE_GLOBS.map(pattern => `**/${pattern}`)];
	// Match workbench getExcludes: search settings override the same files key,
	// including false. Never turn a conditional exclusion into a negative rg glob.
	const entries = {
		...configuration.getValue<IExpression>('files.exclude', { resource }),
		...configuration.getValue<IExpression>('search.exclude', { resource }),
	};
	const siblings = getEmptyExpression(), absoluteSiblings = getEmptyExpression();
	for (const [pattern, value] of Object.entries(entries)) {
		if (value === true) { exclude.push(pattern, pattern + '/**'); }
		else if (value && typeof value === 'object' && typeof value.when === 'string') {
			const clauses = isAbsolute(pattern) ? absoluteSiblings : siblings;
			clauses[pattern] = { when: value.when };
		}
	}
	// File search evaluates both kinds of patterns during tree traversal.
	const relativeRule = Object.keys(siblings).length ? parse(siblings, { trimForExclusions: true }) : undefined;
	const absoluteRule = Object.keys(absoluteSiblings).length ? parse(absoluteSiblings, { trimForExclusions: true }) : undefined;
	exclude.push(...patterns('ai.index.exclude', []));
	const provider = getUserAIConfiguration<string>(configuration, 'ai.apiType', 'openai');
	const endpoint = getUserAIConfiguration<string>(configuration, 'ai.apiBase', '');
	const embeddingModel = provider === 'extension' ? getUserAIConfiguration(configuration, 'ai.modelId', '') : 'text-embedding-3-small';
	return {
		maxFiles: number('ai.index.maxFiles', 10000, 1, 100000),
		worker: configuration.getValue<boolean>('ai.index.worker', { resource }) === true,
		syntaxChunks: resource.scheme === 'file' && useIndexSyntax(configuration),
		maxMemoryMB: number('ai.index.maxMemoryMB', 256, 16, 4096),
		batchSize: number('ai.index.batchSize', 16, 1, 128),
		requestInterval: number('ai.index.requestInterval', 200, 0, 60000),
		include: patterns('ai.index.include', ['**/*']), exclude,
		siblingExclude: absoluteRule ? (path, base, hasSibling) => relativeRule?.(path, base, hasSibling) || absoluteRule(join(root, path), base, hasSibling) : relativeRule,
		// Changing the endpoint/provider invalidates old vectors, even when their dimensions happen to match.
		embeddingKey: indexSpaceKey(provider, endpoint || (provider === 'openai' ? 'https://api.openai.com/v1' : ''), embeddingModel),
		legacyEmbeddingKey: JSON.stringify(['chunks-v2', provider, endpoint, embeddingModel]),
		embeddingRoutes: resource.scheme === 'file' ? readIndexEmbeddingRoutes(configuration) : undefined,
	};
}

export function useIndexSyntax(configuration: IConfigurationService): boolean {
	const setting = configuration.inspect<boolean>('ai.index.syntaxChunks');
	return (setting.policyValue ?? setting.userLocalValue) === true;
}
