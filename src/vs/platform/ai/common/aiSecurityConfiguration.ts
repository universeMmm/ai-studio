/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { IConfigurationService } from '../../configuration/common/configuration.js';
import type { AIProviderId } from './aiTypes.js';
import { localize } from '../../../nls.js';

/** Credentials and execution policy must never inherit repository configuration. */
export function getUserAIConfiguration<T>(configuration: IConfigurationService, key: string, fallback: T): T {
	const inspected = configuration.inspect<T>(key);
	return inspected.policyValue ?? inspected.userValue ?? inspected.applicationValue ?? inspected.defaultValue ?? fallback;
}

export interface AICredentialTarget {
	readonly provider: AIProviderId;
	readonly origin: string;
}

/** An explicit exception for one exact local URL, never an origin-wide preference. */
export interface AIKeylessEndpoint {
	readonly provider: AIProviderId;
	readonly endpoint: string;
}

export function getLocalModelEndpoint(provider: string, endpoint: string): AIKeylessEndpoint | undefined {
	try {
		const target = getAICredentialTarget(provider, endpoint);
		const url = new URL(endpoint);
		// Match the entire canonical hostname. Never treat arbitrary DNS names, private
		// networks, wildcard bind addresses or URLs containing tokens as loopback.
		if (url.hostname !== 'localhost' && url.hostname !== '[::1]' && !/^127\.\d+\.\d+\.\d+$/.test(url.hostname)) { return undefined; }
		if (endpoint.includes('?') || endpoint.includes('#')) { return undefined; }
		return { provider: target.provider, endpoint };
	} catch {
		return undefined;
	}
}

export function getApprovedKeylessEndpoint(provider: string, endpoint: string, approval: unknown): AIKeylessEndpoint | undefined {
	if (!approval || typeof approval !== 'object') { return undefined; }
	const binding = approval as Partial<AIKeylessEndpoint>;
	if (binding.provider !== provider || binding.endpoint !== endpoint) { return undefined; }
	return getLocalModelEndpoint(provider, endpoint);
}

/** Only an explicit and still valid binding permits a request with no key. */
export function getModelRequestKey(provider: string, endpoint: string, credential: string | AIKeylessEndpoint): string {
	if (getApprovedKeylessEndpoint(provider, endpoint, credential)) { return ''; }
	if (typeof credential === 'string' && credential.trim()) { return credential.trim(); }
	throw new Error(localize('studio.models.keyRequired', '请输入 API 密钥。仅本机回环地址可勾选免密连接。'));
}

export function getAICredentialTarget(provider: string, apiBase: string): AICredentialTarget {
	if (provider !== 'openai' && provider !== 'anthropic') {
		throw new Error('Unsupported AI provider.');
	}
	const endpoint = new URL(apiBase || (provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'));
	if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
		throw new Error('The model endpoint must be an HTTP(S) URL without embedded credentials.');
	}
	return { provider, origin: endpoint.origin };
}

export function getConfiguredAICredentialTarget(configuration: IConfigurationService): AICredentialTarget {
	return getAICredentialTarget(
		getUserAIConfiguration(configuration, 'ai.apiType', 'openai'),
		getUserAIConfiguration(configuration, 'ai.apiBase', ''),
	);
}
