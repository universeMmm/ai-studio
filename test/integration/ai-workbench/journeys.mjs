/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const suites = {
	1: ['workbench', 'keyboard', 'comparison', 'session-worktree', 'sharing'],
	2: ['workbench', 'external-file', 'edit-review', 'projects', 'project-journey', 'run-events'],
	3: ['index', 'index:syntax', 'callers', 'delegation', 'background-tasks', 'workflows'],
	4: ['slash-commands', 'extensions', 'tool-providers', 'llm-providers', 'notebook', 'run-checks', 'artifacts', 'sharing'],
};
const specialReports = {
	keyboard: 'ai-keyboard/after/report.json',
	comparison: 'ai-comparison/after/report.json',
	'edit-review': 'ai-edit-review-multi/report.json',
	extensions: 'ai-capabilities/extension-report.json',
	index: 'ui-redesign/studio-index-runtime-report.json',
};
const { values } = parseArgs({ options: { group: { type: 'string', default: '1,2,3,4' }, 'dry-run': { type: 'boolean' } } });
if (!/^[1-4](,[1-4])*$/.test(values.group)) { throw new Error('Use --group 1,2,3,4 or a subset.'); }
const groups = [...new Set(values.group.split(',').map(Number))];
const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts;
const steps = [...new Set(groups.flatMap(group => suites[group]))].map(name => {
	const script = 'test:ai:' + name;
	if (!scripts[script]) { throw new Error('Missing npm script ' + script); }
	return {
		groups: groups.filter(group => suites[group].includes(name)),
		script, args: name === 'edit-review' ? ['--', '--multi-root'] : [],
		report: specialReports[name] ?? 'ai-' + name.replaceAll(':', '-') + '/report.json',
		status: 'not-run',
	};
});

// Restrict untracked inputs to project sources and build inputs. Never enumerate user profiles or local settings.
const scope = [
	'src', 'extensions', 'native/ai-file', 'build', 'scripts', 'test/unit/ai', 'test/smoke/ai-smoke.test.ts',
	'test/integration/ai-workbench', 'test/integration/ai-index', 'test/integration/ai-capabilities',
	'package.json', 'package-lock.json', 'product.json', 'gulpfile.mjs', 'eslint.config.js', '.nvmrc',
];
const sourceFile = /\.(?:[cm]?[jt]sx?|jsonc?|css|scss|less|html|svg|sh|ps1|cmd|bat|cc|cpp|c|h|hpp|gyp|wasm)$/i;
const excluded = /(^|\/)(?:\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.vscode|node_modules|(?:credentials|secrets?)\.json|[^/]*\.(?:key|pem|p12|pfx))(?:\/|$)/i;
const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' });
const sha256 = data => createHash('sha256').update(data).digest('hex');

function fingerprint(names) {
	const hash = createHash('sha256');
	const directories = new Set([path.resolve(root)]);
	let files = 0;
	for (const name of [...new Set(names)].sort()) {
		if (!name || excluded.test(name)) { continue; }
		const file = path.join(root, name);
		// A tracked directory may have been replaced locally by a link.
		for (let dir = path.dirname(file); !directories.has(dir); dir = path.dirname(dir)) {
			if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) { throw new Error('Unexpected source directory link.'); }
			directories.add(dir);
		}
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		// Include deletions and file kinds. Do not read the target of a link.
		const digest = stat?.isFile() ? sha256(fs.readFileSync(file)) : stat ? 'non-file' : 'missing';
		hash.update(JSON.stringify([name, stat?.mode, digest]) + '\n');
		files++;
	}
	return { entries: files, sha256: hash.digest('hex') };
}

function snapshot() {
	const tracked = git('ls-files', '-z', '--', ...scope).split('\0');
	const untracked = git('ls-files', '-oz', '--exclude-standard', '--', ...scope).split('\0').filter(name => sourceFile.test(name));
	const out = path.join(root, 'out');
	const built = fs.lstatSync(out, { throwIfNoEntry: false })?.isDirectory()
		&& fs.existsSync(path.join(out, 'main.js')) && fs.existsSync(path.join(out, 'vs/workbench/workbench.desktop.main.js'));
	const files = built ? fs.readdirSync(out, { recursive: true, withFileTypes: true })
		.filter(entry => !entry.isDirectory())
		.map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')) : [];
	return {
		commit: git('rev-parse', '--verify', 'HEAD').trim(),
		source: fingerprint([...tracked, ...untracked]),
		out: built ? fingerprint(files) : null,
	};
}

function stamp(file) {
	const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	return stat?.isFile() ? [stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join('/') : undefined;
}

function inspect(file, previous) {
	const current = stamp(file);
	if (!current || current === previous) { return { verified: false, reason: 'missing-or-stale' }; }
	const bytes = fs.readFileSync(file);
	const data = JSON.parse(bytes);
	const checks = Object.values(data.checks ?? {});
	// Several older suites use assertion failures + an array of completed checks. The
	// index suite also records expected diagnostics, so errors.length is not a verdict.
	const flag = data.pass ?? data.passed ?? data.success;
	const verified = (flag === true || flag === undefined && checks.length > 0)
		&& checks.every(item => item === true || typeof item === 'string' && item.length > 0);
	return { verified, checks: checks.length, sha256: sha256(bytes) };
}

function execute(step, directory) {
	const file = path.join(root, '.build', step.report);
	const start = performance.now();
	step.log = step.script.replaceAll(':', '-') + '.log';
	step.exitCode = null;
	step.status = 'failed';
	try {
		const previous = stamp(file);
		const log = fs.openSync(path.join(directory, step.log), 'wx', 0o600);
		try {
			const cli = process.env.npm_execpath;
			const args = ['run', step.script, ...step.args];
			// npm run supplies npm-cli.js. Direct invocation on Windows uses the npm.cmd shim.
			const command = cli ? [process.execPath, cli] : process.platform === 'win32' ? ['cmd.exe', '/d', '/c', 'npm.cmd'] : ['npm'];
			const result = spawnSync(command[0], [...command.slice(1), ...args], {
				cwd: root, windowsHide: true, stdio: ['ignore', log, log],
			});
			step.exitCode = result.status;
			if (result.signal) { step.signal = result.signal; }
			if (result.error) { step.error = result.error.code ?? 'spawn'; }
		} finally {
			fs.closeSync(log);
		}
		step.evidence = inspect(file, previous);
		if (step.exitCode === 0 && step.evidence.verified) { step.status = 'passed'; }
	} catch (error) {
		step.error = error.code ?? 'invalid-report';
	} finally {
		step.elapsedMs = Math.round(performance.now() - start);
	}
}

const report = {
	schema: 1, platform: process.platform, arch: process.arch, node: process.version,
	groups, steps, startedAt: new Date().toISOString(), before: snapshot(),
	segments: 'not-run', fullAcceptance: 'not-verified',
};
if (values['dry-run']) {
	console.log(JSON.stringify(report, null, 2));
} else {
	if (!report.before.out) { throw new Error('Missing compiled desktop. Build the development workbench first.'); }
	const directory = path.join(root, '.build', 'ai-journeys', randomUUID());
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const persist = () => fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
	console.log(path.relative(root, directory));
	report.segments = 'running';
	persist();
	for (const step of steps) {
		console.log('Running ' + step.script);
		execute(step, directory);
		console.log(step.status + ' (' + step.elapsedMs + ' ms)');
		persist();
	}
	try {
		report.after = snapshot();
		report.unchanged = JSON.stringify(report.before) === JSON.stringify(report.after);
	} catch {
		report.unchanged = false;
	}
	report.finishedAt = new Date().toISOString();
	report.segments = report.unchanged && steps.every(step => step.status === 'passed') ? 'passed' : 'failed';
	persist();
	console.log('Local segments ' + report.segments + '. Full acceptance not verified.');
	if (report.segments !== 'passed') { process.exitCode = 1; }
}
