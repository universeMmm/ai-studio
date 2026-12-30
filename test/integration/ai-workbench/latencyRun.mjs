/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { measureTool, teamLatencyFixture } from './latency.mjs';

const root = new URL('../../../', import.meta.url);

function git(...args) {
	try {
		return execFileSync('git', args, { cwd: fileURLToPath(root), encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
	} catch { return undefined; }
}

// Fingerprint selected executable modules, not the current source files. A local
// checkout can have both an uncommitted change and an older transpiled build.
function buildHash(team) {
	const hash = createHash('sha256');
	try {
		if (team) {
			for (const file of [
				'test/unit/ai/teamProjectFixture',
				...['teamLoopback', 'teamPause', 'teamDraft', 'teamUndo', 'teamWorktree', 'teamSkill', 'teamVerification', 'testMocks'].map(name => 'test/unit/ai/helpers/' + name),
				...['aiAgentService', 'aiModelService', 'subAgentManager', 'toolExecutor'].map(name => 'src/vs/platform/ai/browser/' + name),
				...['toolRuntime', 'toolCheck', 'inputRecord', 'modelRequestTrace', 'teamModelInput', 'teamToolResults', 'teamCoordination', 'teamSubagents', 'modelTeam', 'teamTurn', 'agentExecution', 'delegation',
					'systemPrompt', 'agentSkills', 'projectSkillInput', 'teamToolInput', 'customProvider', 'anthropicProvider'].map(name => 'src/vs/platform/ai/common/' + name),
			]) {
				hash.update(readFileSync(new URL('.build/test-ai/' + file + '.js', root)));
			}
			return hash.digest('hex');
		}
		for (const module of [
			'platform/ai/browser/aiAgentService', 'platform/ai/browser/aiModelService', 'platform/ai/browser/toolExecutor',
			'platform/ai/common/sessionReading', 'workbench/contrib/aiChat/browser/aiStudioChatAgent',
			'workbench/contrib/aiContextView/browser/aiContextView', 'workbench/contrib/studioShell/browser/studioShell.contribution',
		]) {
			hash.update(readFileSync(new URL('out/vs/' + module + '.js', root)));
		}
		return hash.digest('hex');
	} catch { return null; }
}

export function latencyRevision(fixture) {
	const team = fixture === teamLatencyFixture;
	const status = git('status', '--porcelain', '--untracked-files=normal', '--', 'src', 'native', 'test/integration/ai-workbench', 'package.json',
		...(team ? ['test/unit/ai', 'scripts/ai-team-latency.mjs'] : []));
	return { commit: git('rev-parse', '--verify', 'HEAD') ?? null, dirty: status === undefined ? null : !!status, build: buildHash(team) };
}

export function createLatencyRun({ fixture, corpus, model }) {
	const series = process.env.AI_LATENCY_SERIES ?? randomUUID();
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(series)) {
		throw new Error('AI_LATENCY_SERIES must be a fresh random UUID for this single-machine measurement session.');
	}
	const cpu = os.cpus()[0]?.model.trim().replace(/[^a-zA-Z0-9 @()+._-]/g, '').slice(0, 100);
	return {
		schema: 1, runId: randomUUID(), series, fixture, corpus, model, service: 'loopback',
		revision: latencyRevision(fixture),
		environment: {
			platform: process.platform, arch: process.arch, release: os.release(), cpu: cpu || 'unknown',
			cpus: os.availableParallelism(), memoryBytes: os.totalmem(), node: process.version,
			electronTarget: JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).devDependencies.electron,
		},
		samples: [],
	};
}

// Values are OS-reported working sets in KiB. Keep the browser process and
// largest renderer separate: summing the whole app can count shared pages twice.
export async function sampleDesktopMemory(app) {
	const metrics = await app.evaluate(({ app }) => app.getAppMetrics().map(({ type, memory }) => ({
		type, current: memory.workingSetSize, peak: memory.peakWorkingSetSize,
	})));
	const sample = {};
	for (const [type, name] of [['Browser', 'browser'], ['Tab', 'renderer']]) {
		for (const [key, suffix] of [['current', 'WorkingSetBytes'], ['peak', 'PeakWorkingSetBytes']]) {
			const sizes = metrics.filter(item => item.type === type && item[key] > 0).map(item => item[key]);
			if (sizes.length) { sample[name + suffix] = Math.max(...sizes) * 1024; }
		}
	}
	return sample;
}

// Capture one fixture call on the renderer's monotonic clock. A transport
// round trip additionally includes model parsing, IPC and the next HTTP request.
export async function observeTool(page, name, id) {
	const observer = await page.evaluateHandle(async ({ name, id }) => {
		const base = location.href.split('/out/')[0] + '/out/vs/';
		const [{ WorkbenchContributionsRegistry }, { IAIAgentService }, { IDiffRecorder }, { auditKey }] = await Promise.all([
			'workbench/common/contributions', 'platform/ai/browser/aiAgentService', 'platform/ai/common/diffRecorder', 'platform/ai/common/toolAudit',
		].map(module => import(base + module + '.js')));
		return WorkbenchContributionsRegistry.INSTANCE.instantiationService.invokeFunction(accessor => {
			const agent = accessor.get(IAIAgentService);
			const audit = accessor.get(IDiffRecorder).audit;
			const times = {};
			const call = auditKey(id);
			let request, session, operation;
			const queued = agent.onDidAddStep(step => {
				if (step.type !== 'tool_use' || step.toolCallId !== id || step.toolName !== name || !agent.execution?.requestId) { return; }
				times.queuedAt = performance.now();
				session = agent.sessionId;
				request = auditKey(agent.execution.requestId);
			});
			const executed = audit.onDidChange(() => {
				const now = performance.now();
				if (!session) { return; }
				const event = audit.list(session).at(-1);
				if (!event || event.request !== request || event.call !== call || event.tool !== name || event.delegated) { return; }
				operation ??= event.operation;
				if (operation !== event.operation) { return; }
				if (event.action === 'started') { times.startedAt ??= now; }
				if (event.action === 'completed') { times.endedAt = now; }
			});
			return () => { queued.dispose(); executed.dispose(); return times; };
		});
	}, { name, id });
	return async () => {
		try { return measureTool({ name, id, ...await observer.evaluate(stop => stop()) }); }
		finally { await observer.dispose(); }
	};
}
