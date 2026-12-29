/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { analyzeLatency } from '../test/integration/ai-workbench/latency.mjs';
import { latencyMarkdown } from '../test/integration/ai-workbench/latencyReport.mjs';
import { latencyRevision } from '../test/integration/ai-workbench/latencyRun.mjs';

const usage = [
	'node scripts/ai-latency.mjs [--markdown] [--check-current] [--baseline FILE]... FILE...',
	'',
	'Accepts raw workbench, session-reading and team research reports or their latency sections.',
	'Keep each capture under a distinct name. Use one fresh AI_LATENCY_SERIES UUID',
	'for each same-machine series, including its baseline and candidate revisions.',
	'Reports without an explicit series are isolated. No machine identifier is recorded.',
	'',
	'--markdown       Print a job summary instead of JSON.',
	'--check-current  Check current fixture build, commit, host platform and series if supplied.',
	'--baseline FILE  Compare against one earlier revision per series and fixture. Repeatable.',
	'',
	'Compares complete same-machine samples against their measured baseline. Alerts are advisory.',
	'This command does not launch the desktop, contact providers, or infer a production baseline.',
].join('\n');

async function load(file, index) {
	try {
		return JSON.parse(await readFile(file, 'utf8'));
	} catch {
		throw new Error('Cannot read JSON input ' + (index + 1) + '.');
	}
}

function checkCurrent(result) {
	for (const { revision, environment, series, service, fixture } of result.groups) {
		const actual = latencyRevision(fixture);
		if (!actual.commit || !actual.build || actual.dirty === null) { throw new Error('Unavailable build fingerprint or revision'); }
		if (revision.commit !== actual.commit || revision.build !== actual.build || revision.dirty !== actual.dirty
			|| process.env.GITHUB_SHA && revision.commit !== process.env.GITHUB_SHA
			|| environment.platform !== process.platform || environment.arch !== process.arch
			|| process.env.AI_LATENCY_SERIES && series !== process.env.AI_LATENCY_SERIES
			|| service !== 'loopback') {
			throw new Error('Latency report does not match this checkout, platform, loopback service or measurement series');
		}
	}
}

try {
	const { values, positionals } = parseArgs({
		allowPositionals: true, options: {
			help: { type: 'boolean', short: 'h' }, markdown: { type: 'boolean' },
			'check-current': { type: 'boolean' }, baseline: { type: 'string', multiple: true, default: [] },
		},
	});
	if (values.help) {
		console.log(usage);
	} else {
		if (!positionals.length) { throw new Error(usage); }
		const reports = await Promise.all(positionals.map(load));
		const baseline = await Promise.all(values.baseline.map(load));
		const result = analyzeLatency(reports, baseline);
		if (values['check-current']) { checkCurrent(result); }
		console.log(values.markdown ? latencyMarkdown(result) : JSON.stringify(result, null, 2));
	}
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
