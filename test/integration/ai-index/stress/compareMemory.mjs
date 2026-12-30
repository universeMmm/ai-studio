/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

async function tree(root) {
	if (process.platform === 'win32') {
		const { getProcessList, ProcessDataFlag } = await import('@vscode/windows-process-tree');
		return new Promise((resolve, reject) => getProcessList(root, list => {
			if (!list) { reject(new Error('Cannot sample desktop process tree')); return; }
			resolve(list.map(({ pid, memory }) => ({ pid, bytes: memory })));
		}, ProcessDataFlag.Memory));
	}
	const { stdout } = await promisify(execFile)('ps', ['-ax', '-o', 'pid=,ppid=,rss='], { maxBuffer: 8 * 1024 * 1024 });
	const children = new Map(), rss = new Map();
	for (const line of stdout.trim().split('\n')) {
		const [pid, parent, kb] = line.trim().split(/\s+/).map(Number);
		rss.set(pid, kb * 1024);
		if (!children.has(parent)) { children.set(parent, []); }
		children.get(parent).push(pid);
	}
	const family = new Set([root]);
	for (const pid of family) { for (const child of children.get(pid) ?? []) { family.add(child); } }
	return Array.from(family, pid => ({ pid, bytes: rss.get(pid) }));
}

// Both totals use simultaneous samples, never sums of independent process peaks.
// The OS tree includes external children such as rg. RSS can count shared pages
// multiple times. Web Workers are threads already included in the renderer.
export async function measureMemory(app, win) {
	const root = app.process().pid;
	const renderer = await win.evaluate(w => w.webContents.getOSProcessId());
	const result = { renderer, electron: { intervalMs: 50 }, tree: { intervalMs: 150 } };
	let stage = 'baseline', inFlight;
	async function sample(group, read) {
		const phase = stage;
		try {
			const processes = await read();
			const total = processes.reduce((sum, item) => sum + item.bytes, 0);
			if (!Number.isFinite(total) || !processes.some(item => item.pid === renderer)) { throw new Error('Invalid memory sample'); }
			for (const name of ['all', phase]) {
				const data = group[name] ??= { samples: 0, peakBytes: 0, rendererPeakBytes: 0 };
				data.samples++;
				data.rendererPeakBytes = Math.max(data.rendererPeakBytes, processes.find(item => item.pid === renderer).bytes);
				if (total > data.peakBytes) { Object.assign(data, { peakBytes: total, processes }); }
			}
		} catch (error) { group.error = error.message; }
	}
	const system = () => sample(result.tree, () => tree(root));
	const electron = () => sample(result.electron, () => app.evaluate(({ app }) => app.getAppMetrics().map(m => ({
		pid: m.pid, type: m.type, bytes: 1024 * m.memory.workingSetSize,
	}))));
	await Promise.all([system(), electron()]);
	// Sampling stays outside the renderer so a busy renderer cannot block it.
	const timers = [setInterval(() => { inFlight ??= system().finally(() => { inFlight = undefined; }); }, result.tree.intervalMs), setInterval(electron, result.electron.intervalMs)];
	return {
		result,
		mark: name => { stage = name; },
		async stop() {
			timers.forEach(clearInterval);
			await Promise.all([inFlight, electron()]);
		},
	};
}
