/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { StringSHA1 } from '../../../base/common/hash.js';
import type { IConfigurationService } from '../../configuration/common/configuration.js';
import { isStudioLLMKey } from './llmProvider.js';
import { modelEndpoint } from './modelTransport.js';

export interface IndexEmbeddingRoute {
	readonly provider: 'openai' | 'extension';
	readonly endpoint: string;
	readonly model: string;
	readonly dimensions?: number;
}

// The persistent space ID identifies compatible vectors. It never grants
// permission to send text, even if another language still uses this space.
const bindings = new WeakMap<IndexEmbeddingRoute, { configuration: IConfigurationService; language: string }>();

export function indexEmbeddingKey(route: IndexEmbeddingRoute): string {
	return indexSpaceKey(route.provider, route.endpoint, route.model, route.dimensions);
}

export function indexSpaceKey(provider: string, apiBase: string, model: string, dimensions?: number): string {
	const endpoint = new StringSHA1();
	endpoint.update(apiBase);
	return JSON.stringify(['chunks-v2', provider, endpoint.digest(), model, dimensions ?? null]);
}

function parseRoute(value: unknown): IndexEmbeddingRoute | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)
		|| !['provider', 'endpoint', 'model'].every(key => Object.hasOwn(value, key))
		|| Object.keys(value).some(key => !['provider', 'endpoint', 'model', 'dimensions'].includes(key))) { return null; }
	const raw = value as Partial<IndexEmbeddingRoute>;
	const { provider, endpoint, model } = raw;
	const dimensions = Object.hasOwn(raw, 'dimensions') ? raw.dimensions : undefined;
	if ((provider !== 'openai' && provider !== 'extension')
		|| typeof endpoint !== 'string' || !endpoint || endpoint.length > 4096 || /[\s\p{Cc}\p{Cf}\\]/u.test(endpoint)
		|| typeof model !== 'string' || !model || model.length > 256 || /[\s\p{Cc}\p{Cf}]/u.test(model)
		|| (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 65536))) { return null; }
	if (provider === 'extension') {
		if (!isStudioLLMKey(endpoint)) { return null; }
	} else {
		if (!/^https?:\/\/[^/]/i.test(endpoint)) { return null; }
		try { modelEndpoint(endpoint); } catch { return null; }
	}
	return Object.freeze({ provider, endpoint, model, ...(dimensions === undefined ? {} : { dimensions }) });
}

function declarations(configuration: IConfigurationService, only?: string): Map<string, IndexEmbeddingRoute | null> {
	const inspected = configuration.inspect<unknown>('ai.index.embeddingRoutes');
	const settings = inspected.policyValue !== undefined ? inspected.policyValue : inspected.userLocalValue;
	const routes = new Map<string, IndexEmbeddingRoute | null>();
	if (!settings || typeof settings !== 'object' || Array.isArray(settings)) { return routes; }
	for (const [key, value] of Object.entries(settings)) {
		const language = key.trim().toLowerCase();
		if ((only !== undefined && language !== only) || !/^[a-z0-9][a-z0-9.+_-]{0,127}$/.test(language)) { continue; }
		const route = routes.has(language) || key !== key.trim() ? null : parseRoute(value);
		routes.set(language, route);
	}
	return routes;
}

/** A missing language inherits the default. A declared, invalid route must stay unavailable. */
export function readIndexEmbeddingRoutes(configuration: IConfigurationService): ReadonlyMap<string, IndexEmbeddingRoute | null> {
	const routes = declarations(configuration);
	for (const [language, route] of routes) {
		if (route) { bindings.set(route, { configuration, language }); }
	}
	return routes;
}

/** Recheck the exact language declaration on dispatch, withdrawal and completion. */
export function isCurrentIndexEmbeddingRoute(configuration: IConfigurationService, route: IndexEmbeddingRoute): boolean {
	const binding = bindings.get(route);
	if (binding?.configuration !== configuration) { return false; }
	const active = declarations(configuration, binding.language).get(binding.language);
	return !!active && active.provider === route.provider && active.endpoint === route.endpoint
		&& active.model === route.model && active.dimensions === route.dimensions;
}
