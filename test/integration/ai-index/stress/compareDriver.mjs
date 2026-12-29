/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Playwright serializes this function into the workbench renderer.
export async function connect(dimensions) {
	const base = location.href.split('/out/')[0] + '/out/vs/';
	const [{ WorkbenchContributionsRegistry }, { IAIIndexService }, { IConfigurationService, ConfigurationTarget }, { IAIModelService }, { IChatWidgetService }] = await Promise.all([
		'workbench/common/contributions', 'platform/ai/browser/aiIndexService', 'platform/configuration/common/configuration',
		'platform/ai/browser/aiModelService', 'workbench/contrib/chat/browser/chat',
	].map(name => import(base + name + '.js')));
	return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(a => {
		const index = a.get(IAIIndexService), config = a.get(IConfigurationService);
		const widget = a.get(IChatWidgetService).getAllWidgets().find(w => w.domNode.closest('.studio-thread'));
		const builder = () => index.indexes.values().next().value?.builder;
		const store = () => builder().getStore();
		const stats = () => index.stats;
		const provider = { files: 0, queries: 0, buildMs: 0, queryMs: 0 };
		const diagnostics = () => ({ ...builder()?.diagnostics(), ...provider });
		const snapshot = () => ({ stats: stats(), diagnostics: diagnostics(), worker: builder()?.options.worker });
		const targetText = () => store().getMetadata([...store().filePaths].find(p => p.endsWith('file-011999.ts')))?.text;
		let release, lateSignal;
		// Same dense vectors as workspace.mjs. Only the provider is simulated.
		a.get(IAIModelService).embed = async (texts, signal) => {
			signal?.throwIfAborted();
			if (!lateSignal && texts.some(text => text.includes('RECOVERY_MARKER'))) {
				// A slow provider completes even after cancellation.
				lateSignal = signal;
				await new Promise(resolve => { release = resolve; });
			}
			const start = performance.now();
			const vectors = texts.map(text => {
				let state = (Number(/value(\d+)/.exec(text)?.[1] ?? 0) + 1) >>> 0;
				const vector = new Float32Array(dimensions);
				for (let i = 0; i < dimensions; i++) {
					state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
					vector[i] = (state >>> 0) / 0xffffffff - 0.5;
				}
				return Array.from(vector);
			});
			if (/^value\d+$/.test(texts[0])) { provider.queries++; provider.queryMs += performance.now() - start; }
			else { provider.files += texts.length; provider.buildMs += performance.now() - start; }
			return vectors;
		};

		let key;
		document.addEventListener('keydown', event => {
			if (event.key.length === 1) {
				key = { value: event.key, trusted: event.isTrusted, start: event.timeStamp, state: stats().state, files: stats().totalFiles };
			}
		}, true);
		widget.inputEditor.onDidChangeModelContent(() => {
			if (key) { key.modelMs = performance.now() - key.start; }
		});
		const input = async () => {
			await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			const frameMs = key && performance.now() - key.start;
			const lines = widget.inputEditor.getDomNode().querySelector('.view-lines');
			return { ...key, frameMs, text: widget.getInput(), visible: lines?.textContent };
		};

		// Hybrid and keyword phases overlap. Attribute the semantic scan separately
		// via diagnostics(), including packing, waiting and worker execution.
		let keywordMs = 0;
		const keyword = index.keywordSearch.bind(index);
		index.keywordSearch = async (...args) => {
			const start = performance.now();
			try { return await keyword(...args); } finally { keywordMs += performance.now() - start; }
		};
		const search = async id => {
			const before = diagnostics(), state = stats();
			const previousKeyword = keywordMs, start = performance.now();
			const hits = await index.search('value' + id, 10);
			const elapsedMs = performance.now() - start, after = diagnostics();
			const diff = {};
			for (const name of ['vectorMs', 'workerMs', 'transferMs', 'bytesSent', 'batches', 'fallbacks', 'restarts', 'generation', 'queryMs']) {
				diff[name] = after[name] - before[name];
			}
			return { id, elapsedMs, state: state.state, files: state.totalFiles, keywordMs: keywordMs - previousKeyword, ...diff, hits };
		};

		return {
			input, snapshot, stats, search, targetText,
			enable: value => config.updateValue('ai.index.enabled', value, ConfigurationTarget.USER_LOCAL),
			async exitWorker(id) {
				const scan = store().semanticWorker, original = scan.client;
				let exited = false;
				scan.client = {
					dispose: () => original.dispose(),
					proxy: {
						$score: (...args) => {
							const task = original.proxy.$score(...args);
							queueMicrotask(() => { if (!exited) { exited = true; original.dispose(); } });
							return task;
						},
					},
				};
				const result = await search(id);
				return { exited, result, restart: await search(id) };
			},
			async cancelQuery() {
				const controller = new AbortController(), before = diagnostics();
				const start = performance.now();
				// Arm only once the semantic scan starts. The embedding scheduler
				// yields a task even at zero interval and can outlast a short timer.
				let abortAt;
				const target = store(), searchSemantic = target.searchSemantic;
				target.searchSemantic = (...args) => {
					// Abort after real work has started and yielded. A timer can lose
					// to an entire foreground scan on a warm 12k-file index.
					const pending = searchSemantic.apply(target, args);
					queueMicrotask(() => { abortAt = performance.now(); controller.abort(); });
					return pending;
				};
				try { await index.search('value11999', 10, controller.signal); return { rejected: false }; }
				catch (error) {
					const end = performance.now();
					return { rejected: error.name === 'AbortError', totalMs: end - start, afterAbortMs: end - abortAt, batches: diagnostics().batches - before.batches };
				} finally {
					target.searchSemantic = searchSemantic;
				}
			},
			held: () => !!release,
			async cancelBuild() {
				const before = targetText(), start = performance.now();
				index.cancel();
				release();
				await index.queue.queue(async () => {});
				return { before, after: targetText(), aborted: lateSignal.aborted, drainedMs: performance.now() - start, ...snapshot() };
			},
			restart: () => index.reindex(),
		};
	});
}
