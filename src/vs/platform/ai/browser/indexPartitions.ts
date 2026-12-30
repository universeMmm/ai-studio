/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { extname } from '../../../base/common/path.js';
import { indexEmbeddingKey, type IndexEmbeddingRoute } from '../common/indexEmbedding.js';
import type { IndexSearchScope } from '../common/indexStore.js';
import type { IndexOptions } from './indexOptions.js';

const languages = new Map(Object.entries({
	ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
	js: 'javascript', mjs: 'javascript', cjs: 'javascript', es6: 'javascript', pac: 'javascript', jsx: 'javascriptreact',
	py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', cs: 'csharp', rb: 'ruby',
}));

export function indexLanguage(file: string): string {
	const ext = extname(file).slice(1).toLowerCase();
	return languages.get(ext) ?? (/^[a-z0-9][a-z0-9+_-]{0,127}$/.test(ext) ? ext : 'plaintext');
}

export interface IndexPartition extends IndexSearchScope {
	readonly languages: Set<string>;
	readonly route?: IndexEmbeddingRoute;
	dimensions?: number;
	unavailable: boolean;
	readonly files: Set<string>;
}

/** One file has one chunking language. Keep routing independent of the
 * discovery and storage queues so a provider outage cannot drop a file. */
export class IndexPartitions {
	private readonly groups = new Map<string, IndexPartition>();
	constructor(private readonly options: IndexOptions) { }

	get routed(): boolean { return !!this.options.embeddingRoutes?.size; }
	get unavailableLanguages(): string[] {
		return [...this.groups.values()].flatMap(group => group.unavailable ? [...group.languages] : []);
	}

	resolve(language: string): IndexPartition {
		const routes = this.options.embeddingRoutes;
		const explicit = routes?.has(language);
		const id = explicit ? language : '';
		let group = this.groups.get(id);
		if (!group) {
			const route = routes?.get(id);
			const files = new Set<string>();
			group = {
				route: route ?? undefined, languages: new Set(), dimensions: route?.dimensions,
				unavailable: route === null, files,
				embeddingKey: route ? indexEmbeddingKey(route) : this.options.embeddingKey,
				accepts: file => files.has(file),
			};
			this.groups.set(id, group);
		}
		if (this.routed) { group.languages.add(language || 'plaintext'); }
		return group;
	}

	ready(): IndexPartition[] {
		return [...this.groups.values()].filter(group => !group.unavailable && group.files.size);
	}

	forget(file: string): void {
		const language = indexLanguage(file);
		this.groups.get(this.options.embeddingRoutes?.has(language) ? language : '')?.files.delete(file);
	}

	reset(): void { this.groups.clear(); }
}
