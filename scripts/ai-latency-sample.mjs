/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const count = Number(process.argv[2] ?? 3);
if (!Number.isInteger(count) || count < 1 || count > 50) { throw new Error('Expected a sample count from 1 to 50'); }
const series = process.env.AI_LATENCY_SERIES ?? randomUUID();
const root = new URL('../', import.meta.url);
const output = new URL('.build/ai-latency/' + randomUUID() + '/', root);
await mkdir(output, { recursive: true });
console.log('Sampling desktop latency in ' + fileURLToPath(output));
const reports = [];
for (let i = 1; i <= count; i++) {
	for (const [fixture, script] of [['workbench', 'run'], ['session-reading', 'sessionReading']]) {
		const child = spawnSync(process.execPath, ['test/integration/ai-workbench/' + script + '.mjs'], {
			cwd: root, env: { ...process.env, AI_LATENCY_SERIES: series }, stdio: 'inherit', windowsHide: true,
		});
		if (child.error) { throw child.error; }
		if (child.status !== 0) { process.exitCode = child.status ?? 1; throw new Error('Desktop fixture failed: ' + fixture); }
		const source = JSON.parse(await readFile(new URL('.build/ai-' + fixture + '/report.json', root), 'utf8'));
		if (source.latency?.series !== series || !source.latency.samples.length) { throw new Error('No fresh latency samples for ' + fixture); }
		const target = new URL(fixture + '-' + i + '.json', output);
		await writeFile(target, JSON.stringify({ latency: source.latency }, null, 2) + '\n', { flag: 'wx' });
		reports.push(fileURLToPath(target));
	}
}
const result = spawnSync(process.execPath, ['scripts/ai-latency.mjs', ...reports], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
if (result.error) { throw result.error; }
if (result.status !== 0) { throw new Error('Unable to summarize desktop latency'); }
await writeFile(new URL('summary.json', output), result.stdout, { flag: 'wx' });
console.log(result.stdout);
