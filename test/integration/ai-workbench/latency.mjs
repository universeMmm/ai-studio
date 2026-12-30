/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { percentile } from '../ai-index/stress/vectors.mjs';

export const teamLatencyFixture = 'team-research-v1';
const teamStages = ['planRequestMs', 'assignMembersMs', 'dispatchResearchMs', 'collectReportsMs', 'summarizeMs'];
const durations = new Set([
	'readyMs', 'firstFeedbackMs', 'firstChunkMs', 'firstTextMs', 'streamUpdateMs', 'replyMs', 'totalMs',
	'showInputsMs', 'hideInputsMs', 'pauseMs', 'pauseHoldMs', 'resumeMs', 'stopMs', 'restoreMs', 'undoMs', 'toolRoundTripMs',
	'approvalToReplyMs', 'reviewReadyMs',
]);
const memory = new Set(['browserWorkingSetBytes', 'browserPeakWorkingSetBytes', 'rendererWorkingSetBytes', 'rendererPeakWorkingSetBytes']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const token = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,79}$/;
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const duration = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const round = value => Math.round(value * 1000) / 1000;

function requireValue(condition, message) {
	if (!condition) { throw new Error(message); }
}

function fields(value, allowed) {
	requireValue(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => allowed.includes(key)), 'Invalid or unknown latency fields');
}

// All timestamps must come from the same monotonic clock. Waiting for a decision
// is outside the queue and execution windows, even if execution starts immediately.
export function measureTool({ name, id, queuedAt, startedAt, endedAt, approval, requestedAt, decidedAt }) {
	requireValue([name, id].every(value => matches(token, value)), 'Invalid tool identity');
	requireValue([queuedAt, startedAt, endedAt].every(duration) && queuedAt <= startedAt && startedAt <= endedAt, 'Missing or unordered tool timestamps');
	const result = { name, id, queueMs: startedAt - queuedAt, runMs: endedAt - startedAt };
	if ([approval, requestedAt, decidedAt].some(value => value !== undefined)) {
		requireValue(['human', 'automated'].includes(approval) && [requestedAt, decidedAt].every(duration)
			&& queuedAt <= requestedAt && requestedAt <= decidedAt && decidedAt <= startedAt, 'Invalid approval timestamps');
		result.approval = approval;
		result.approvalMs = decidedAt - requestedAt;
		result.queueMs = requestedAt - queuedAt + (startedAt - decidedAt);
	}
	return result;
}

function identity(run) {
	requireValue(run?.schema === 1, 'Expected latency schema 1. Legacy timings lack the necessary provenance.');
	fields(run, ['schema', 'runId', 'series', 'fixture', 'corpus', 'model', 'service', 'environment', 'revision', 'samples']);
	const { series, fixture, corpus, model, service, environment, revision } = run;
	requireValue(matches(uuid, run.runId) && matches(uuid, series), 'Missing run or measurement series UUID');
	requireValue(['loopback', 'live', 'synthetic'].includes(service) && [fixture, corpus, model].every(value => matches(token, value)), 'Invalid service or fixture');
	fields(revision, ['commit', 'dirty', 'build']);
	const { commit, dirty, build } = revision;
	requireValue((commit === null || matches(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/, commit))
		&& (dirty === null || typeof dirty === 'boolean') && (build === null || matches(/^[a-f0-9]{64}$/, build)), 'Invalid revision');
	fields(environment, ['platform', 'arch', 'release', 'cpu', 'cpus', 'memoryBytes', 'node', 'electronTarget']);
	const { platform, arch, release, cpu, cpus, memoryBytes, node, electronTarget } = environment;
	requireValue([platform, arch, release, node, electronTarget].every(value => matches(token, value))
		&& matches(/^[a-zA-Z0-9 @()+._-]{1,100}$/, cpu) && positive(cpus) && positive(memoryBytes), 'Invalid machine specification');
	requireValue(Array.isArray(run.samples) && run.samples.length > 0, 'Empty latency run');
	return {
		series, fixture, corpus, model, service,
		environment: { platform, arch, release, cpu, cpus, memoryBytes, node, electronTarget },
		revision: { commit, dirty, build },
	};
}

function collect(run, rows) {
	const turns = new Set();
	for (const sample of run.samples) {
		fields(sample, ['scenario', 'turn', 'metrics', 'tools']);
		const { scenario, turn, metrics = {}, tools = [] } = sample;
		requireValue(['cold', 'warm', 'long'].includes(scenario) && matches(token, turn) && !turns.has(scenario + '/' + turn), 'Invalid or duplicate latency turn');
		turns.add(scenario + '/' + turn);
		const research = run.fixture === teamLatencyFixture;
		fields(metrics, research ? [...teamStages, 'totalMs'] : [...durations, ...memory]);
		requireValue(Array.isArray(tools) && (Object.keys(metrics).length || tools.length), 'Empty latency sample');
		if (research) {
			requireValue(run.samples.length === 1 && scenario === 'warm' && turn === 'two-members-four-workers' && !tools.length
				&& teamStages.every(stage => duration(metrics[stage])) && duration(metrics.totalMs)
				&& Math.abs(teamStages.reduce((sum, stage) => sum + metrics[stage], 0) - metrics.totalMs) < 0.001,
			'Missing or inconsistent team stages');
		}
		for (const [part, whole] of [
			['firstTextMs', 'replyMs'], ['replyMs', 'totalMs'], ['stopMs', 'totalMs'],
			['pauseHoldMs', 'pauseMs'], ['approvalToReplyMs', 'reviewReadyMs'],
		]) {
			requireValue(!(Object.hasOwn(metrics, part) && Object.hasOwn(metrics, whole) && metrics[part] > metrics[whole]), 'Inconsistent measurement for ' + part);
		}
		const add = (metric, value, tool) => {
			requireValue(memory.has(metric) ? positive(value) : duration(value), 'Invalid measurement for ' + metric);
			const key = { scenario, turn, ...(tool && { tool }), metric };
			const id = JSON.stringify(key);
			if (!rows.has(id)) { rows.set(id, { ...key, values: [] }); }
			rows.get(id).values.push(value);
		};
		for (const [metric, value] of Object.entries(metrics)) { add(metric, value); }
		const calls = new Set();
		for (const tool of tools) {
			fields(tool, ['name', 'id', 'approval', 'queueMs', 'runMs', 'approvalMs']);
			const { name, id, approval } = tool;
			requireValue(matches(token, name) && matches(token, id) && !calls.has(id), 'Invalid or duplicate tool call');
			calls.add(id);
			requireValue(tool.approvalMs === undefined ? approval === undefined : ['human', 'automated'].includes(approval), 'Missing or unexpected approval type');
			const measured = ['queueMs', 'runMs', 'approvalMs'].filter(metric => Object.hasOwn(tool, metric));
			requireValue(measured.length, 'Empty tool measurement');
			for (const metric of measured) { add(metric, tool[metric], { name, id, ...(approval && { approval }) }); }
		}
	}
}

function distribution(values) {
	// Share the nearest-rank definition used by the index stress report.
	return { n: values.length, p50: round(percentile(values, .50)), p95: round(percentile(values, .95)) };
}

function group(reports, seen) {
	const groups = new Map();
	for (const report of reports) {
		requireValue(report?.pass !== false && report?.status !== 'failed' && !report?.pageErrors && !report?.unexpectedRequests, 'Cannot summarize failed desktop checks');
		const run = report?.latency ?? report;
		const metadata = identity(run);
		requireValue(!seen.has(run.runId), 'Duplicate latency run, including across the baseline and current sample');
		seen.add(run.runId);
		const key = JSON.stringify(metadata);
		if (!groups.has(key)) { groups.set(key, { ...metadata, runIds: [], rows: new Map() }); }
		else { comparisonKey(metadata); }
		const result = groups.get(key);
		result.runIds.push(run.runId);
		collect(run, result.rows);
	}
	return groups;
}

function comparisonKey({ revision, ...rest }) {
	requireValue(revision.commit && revision.build && revision.dirty !== null && rest.environment.cpu !== 'unknown', 'Cannot compare unversioned builds or unknown hardware');
	return JSON.stringify(rest);
}

// An advisory for repeatable fixtures, never a production SLA. The reference
// high tail gets another P50–P95 of headroom (at least a quarter of P95 and
// one millisecond for very fast stages). A single slow run is not a shift.
const minimumRuns = 20;
function reviewMeasurement(row, values, current, baseline, humanTurn) {
	if (!row.baseline) { return { status: 'unmatched' }; }
	if (humanTurn || row.tool?.approval === 'human' || row.metric === 'pauseHoldMs' || memory.has(row.metric)) {
		return { status: 'observation' };
	}
	if (row.n !== current || row.baseline.n !== baseline) { return { status: 'partial' }; }
	if (row.n < minimumRuns || row.baseline.n < minimumRuns) { return { status: 'insufficient' }; }
	const { p50, p95 } = row.baseline;
	const limitMs = round(p95 + Math.max(1, p95 * 0.25, p95 - p50));
	const above = values.filter(value => round(value) > limitMs).length;
	const status = row.p50 > limitMs ? 'median' : row.p95 > limitMs && above >= 3 ? 'tail' : 'within';
	return { status, limitMs, above };
}

/** Input files may be full desktop reports or their latency sections. A machine
 * series is explicitly scoped by the operator. Never infer it from CPU specs. */
export function analyzeLatency(reports, baselines = []) {
	requireValue(Array.isArray(reports) && reports.length && Array.isArray(baselines), 'Supply at least one measured run');
	const seen = new Set();
	const current = group(reports, seen);
	const previous = new Map();
	for (const [key, baseline] of group(baselines, seen)) {
		const match = comparisonKey(JSON.parse(key));
		requireValue(!previous.has(match), 'Baseline has multiple revisions for one fixture and environment');
		previous.set(match, baseline);
	}
	const groups = [];
	for (const key of [...current.keys()].sort()) {
		const { rows, runIds, ...metadata } = current.get(key);
		const baseline = previous.size ? previous.get(comparisonKey(metadata)) : undefined;
		requireValue(!previous.size || baseline, 'Baseline does not match the measurement series, hardware, service, fixture, corpus or model');
		const measurements = [];
		const humanTurns = new Set();
		if (baseline) {
			for (const row of [...rows.values(), ...baseline.rows.values()]) {
				if (row.tool?.approval === 'human') { humanTurns.add(row.scenario + '/' + row.turn); }
			}
		}
		let compared = 0;
		for (const id of [...rows.keys()].sort()) {
			const { values, ...label } = rows.get(id);
			const row = { ...label, ...distribution(values) };
			const before = baseline?.rows.get(id);
			if (before) {
				row.baseline = distribution(before.values);
				row.deltaP50 = round(row.p50 - row.baseline.p50);
				row.deltaP95 = round(row.p95 - row.baseline.p95);
				compared++;
			}
			if (baseline) {
				const human = humanTurns.has(row.scenario + '/' + row.turn);
				row.review = metadata.service === 'live' ? { status: 'observation' }
					: reviewMeasurement(row, values, runIds.length, baseline.runIds.length, human);
			}
			measurements.push(row);
		}
		requireValue(!baseline || compared, 'No comparable measurements in baseline');
		const missing = baseline ? [...baseline.rows.keys()].filter(id => !rows.has(id)).sort().map(id => JSON.parse(id)) : [];
		groups.push({
			...metadata, runIds: runIds.sort(), ...(baseline && { baseline: { revision: baseline.revision, runIds: [...baseline.runIds].sort() } }),
			review: {
				minimumRuns, missing, evaluated: measurements.filter(row => row.review?.limitMs !== undefined).length,
				flagged: measurements.filter(row => ['median', 'tail'].includes(row.review?.status)).length,
			},
			measurements,
		});
	}
	return { schema: 1, percentile: 'nearest-rank', groups };
}
