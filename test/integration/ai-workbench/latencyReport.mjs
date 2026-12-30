/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

function version({ commit, dirty, build }) {
	return (commit?.slice(0, 12) ?? 'unknown commit') + (dirty ? ' + local changes' : dirty === null ? ' + unknown state' : '')
		+ ' / ' + (build?.slice(0, 12) ?? 'unknown build');
}

export function latencyMarkdown(result) {
	const lines = [
		'### Agent latency',
		'',
		'Nearest-rank percentiles. With fewer than 20 samples P95 equals the maximum. Warnings are advisory.',
		'Loopback uses a scripted model. Human approval turns and live providers are excluded from alerts.',
		'Memory is the browser or largest renderer working set. Automated approval can include UI actions and screenshots.',
		'',
	];
	for (const group of result.groups) {
		const { environment, baseline, review } = group;
		const sameBuild = baseline && group.revision.build === baseline.revision.build && group.revision.commit === baseline.revision.commit;
		const context = !baseline ? 'No baseline supplied. Timings only.'
			: group.service === 'live' ? 'Live observations only.'
			: !review.evaluated ? 'No complete eligible series. Each side needs at least ' + review.minimumRuns + ' samples.'
			: [sameBuild ? 'Same-build repeatability.' : 'Build comparison.', review.evaluated + ' stages evaluated.', review.flagged + ' flagged.'].join(' ');
		lines.push(
			'#### ' + [group.service, group.model, group.fixture, group.corpus].join(' · '), '',
			[environment.platform, environment.release, environment.arch, environment.cpu, environment.cpus + ' CPUs',
				(environment.memoryBytes / 1024 ** 3).toFixed(1) + ' GiB', 'Node ' + environment.node, 'Electron target ' + environment.electronTarget].join(' · '),
			'',
			'Series ' + group.series.slice(0, 8) + ' · ' + group.runIds.length + ' run(s) · commit / build ' + version(group.revision),
			...(baseline ? ['', 'Baseline commit / build ' + version(baseline.revision)] : []),
			'', context,
			...(review.missing.length ? ['', '**Missing measurements** · ' + review.missing.map(row => [row.scenario, row.turn, row.tool?.id, row.metric].filter(Boolean).join('/')).join(', ')] : []),
			...(review.evaluated ? ['', 'The limit is baseline P95 plus the largest of P95 − P50, 25% of P95, and 1 ms. A tail alert needs at least three runs above it.'] : []),
			'',
			'| Scenario | Turn | Tool / call | Metric | Unit | n | P50 | P95 |' + (baseline ? ' Baseline n | Δ P50 | Δ P95 | Limit | Review |' : ''),
			'| --- | --- | --- | --- | --- | ---: | ---: | ---: |' + (baseline ? ' ---: | ---: | ---: | ---: | --- |' : ''),
		);
		for (const row of group.measurements) {
			const bytes = row.metric.endsWith('Bytes');
			const value = n => n === undefined ? '—' : (bytes ? n / 1024 ** 2 : n).toFixed(3);
			const tool = row.tool && [row.tool.name, row.tool.id, row.tool.approval].filter(Boolean).join(' / ');
			const columns = [row.scenario, row.turn, tool ?? '—', row.metric.replace(/(Ms|Bytes)$/, ''), bytes ? 'MiB' : 'ms', row.n, value(row.p50), value(row.p95)];
			if (baseline) {
				const alert = ['median', 'tail'].includes(row.review.status);
				const label = alert ? '**' + row.review.status + ' · ' + row.review.above + '/' + row.n + ' above**' : row.review.status;
				columns.push(row.baseline?.n ?? '—', value(row.deltaP50), value(row.deltaP95), value(row.review.limitMs), label);
			}
			lines.push('| ' + columns.join(' | ') + ' |');
		}
		lines.push('');
	}
	return lines.join('\n');
}
