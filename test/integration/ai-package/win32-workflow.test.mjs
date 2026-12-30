/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { compileWindows, inspectWindowsHelper } from '../../../native/ai-file/build.mjs';
import { windowsInternalPlan } from '../../../scripts/ai-win32-internal.mjs';

const source = new URL('../../../', import.meta.url);
const yaml = await readFile(new URL('.github/workflows/ai-win32-internal.yml', source), 'utf8');
const workflow = load(yaml);
const job = workflow.jobs.installer;
const steps = job.steps;
const plan = windowsInternalPlan('b'.repeat(40));

test('manual Windows x64 only, read-only repository permission, fixed actions and no signing secrets', () => {
	assert.deepEqual(workflow.on, { workflow_dispatch: null });
	assert.deepEqual(workflow.permissions, { contents: 'read' });
	assert.deepEqual(Object.keys(workflow.jobs), ['installer']);
	assert.equal(job['runs-on'], 'windows-2022');
	assert.equal(job.permissions, undefined);
	assert.equal(job.strategy, undefined);
	assert.equal(job.defaults.run.shell, 'pwsh');
	assert.doesNotMatch(yaml, /secrets\.|--sign\b|--debug-inno\b|continue-on-error|always\(\)|gh release/i);
	const actions = steps.filter(step => step.uses).map(step => step.uses);
	assert.deepEqual(actions.map(action => action.split('@')[0]), ['actions/checkout', 'actions/setup-node', 'actions/upload-artifact']);
	for (const action of actions) { assert.match(action, /@[a-f0-9]{40}$/); }
	const tokenSteps = steps.filter(step => step.env?.GITHUB_TOKEN);
	assert.deepEqual(tokenSteps.map(step => step.run), ['npm.cmd ci --no-audit --no-fund', 'npm.cmd run gulp vscode-win32-x64-min']);
	for (const step of tokenSteps) { assert.equal(step.env.GITHUB_TOKEN, '${{ github.token }}'); }
});

test('binds the checkout, build and inspection to one revision and installs native dependencies', () => {
	assert.equal(steps[0].run, 'git config --global core.longpaths true');
	assert.deepEqual(steps[1].with, { ref: '${{ github.sha }}', 'persist-credentials': false });
	assert.equal(job.env.BUILD_SOURCEVERSION, steps[1].with.ref);
	assert.deepEqual(steps[2].with, { 'node-version-file': '.nvmrc', architecture: plan.arch, 'package-manager-cache': false });
	const prepare = steps[3].run;
	assert.match(prepare, /git rev-parse --verify HEAD/);
	assert.match(prepare, /git --no-optional-locks status --porcelain/);
	assert.match(prepare, /node scripts\/ai-win32-internal\.mjs \$revision/);
	assert.match(prepare, /signtool\.exe/);
	assert.match(prepare, /GITHUB_PATH/);
	assert.equal(steps[4].env.ELECTRON_SKIP_BINARY_DOWNLOAD, '1');
	const commands = steps.filter(step => step.run?.startsWith('npm.cmd ')).map(step => step.run.replace(/^npm\.cmd /, 'npm ').split(' '));
	assert.deepEqual(commands, plan.steps);
	assert.match(steps[5].run, /win32-internal\.test\.mjs .*win32-workflow\.test\.mjs$/);
});

test('resolves the actual locked Inno compiler from the same location as the Windows gulp task', async () => {
	const fromGulp = createRequire(new URL('build/gulpfile.vscode.win32.ts', source));
	const folder = dirname(dirname(fromGulp.resolve('innosetup')));
	const manifest = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'));
	assert.equal(manifest.version, plan.tools.innoSetup);
	const compiler = await stat(join(folder, 'bin', 'ISCC.exe'));
	assert.ok(compiler.isFile() && compiler.size > 0);
});

test('PE inspection distinguishes the three real Windows architectures in the locked ripgrep package without executing them', async () => {
	const exe = arch => fileURLToPath(new URL('node_modules/@vscode/ripgrep-universal/bin/win32-' + arch + '/rg.exe', source));
	const x64 = await inspectWindowsHelper(exe('x64'), 'x64');
	assert.equal(x64.arch, 'x64');
	assert.equal(x64.bytes, (await stat(exe('x64'))).size);
	assert.match(x64.sha256, /^[a-f0-9]{64}$/);
	for (const arch of ['arm64', 'ia32']) {
		await assert.rejects(inspectWindowsHelper(exe(arch), 'x64'), /Invalid Windows AI file helper/);
		await assert.rejects(inspectWindowsHelper(exe(arch), arch), /Unsupported Windows file helper architecture/);
	}
});

test('MSVC invocation uses fixed commands and passes the x64 compiler arguments without a shell', () => {
	const host = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', SystemRoot: 'C:\\Windows' };
	const target = 'C:\\项目 & space\\helper.exe';
	const installation = 'D:\\研究 & Dev\\VS 2022';
	const environment = ['VSCMD_ARG_TGT_ARCH=x64', 'VCToolsInstallDir=D:\\MSVC\\', 'Path=C:\\Tools', 'Include=C:\\Include',
		'LIB=C:\\Lib', 'CL=unexpected', '_CL_=unexpected', 'Link=unexpected', '_Link_=unexpected'].join('\r\n');
	const commands = [];
	const mock = (found, env) => (program, args, options) => {
		commands.push({ program, args, options });
		assert.equal(options.windowsHide, true);
		if (program.endsWith('vswhere.exe')) { return { status: 0, stdout: found }; }
		if (program.endsWith('cmd.exe')) { return { status: 0, stdout: env }; }
		return { status: 0 };
	};
	assert.equal(compileWindows(target, mock(installation + '\r\n', environment), host).status, 0);
	const [finder, setup, compiler] = commands;
	assert.equal(commands.length, 3);
	assert.equal(finder.program, host['ProgramFiles(x86)'] + '\\Microsoft Visual Studio\\Installer\\vswhere.exe');
	assert.ok(finder.args.includes('Microsoft.VisualStudio.Component.VC.Tools.x86.x64'));
	assert.equal(setup.program, 'C:\\Windows\\System32\\cmd.exe');
	assert.equal(setup.options.cwd, installation + '\\Common7\\Tools');
	assert.equal(setup.options.encoding, 'utf16le');
	assert.equal(setup.args.at(-1), 'call VsDevCmd.bat -no_logo -arch=x64 -host_arch=x64 >nul && set');
	assert.equal(compiler.program, 'D:\\MSVC\\bin\\Hostx64\\x64\\cl.exe');
	assert.equal(compiler.options.shell, false);
	for (const key of ['CL', '_CL_', 'LINK', '_LINK_']) { assert.equal(compiler.options.env[key], undefined); }
	assert.ok(compiler.args.some(arg => arg.endsWith('windows.cpp')));
	assert.equal(compiler.options.windowsHide, true);
	assert.equal(compiler.args.some(arg => /(^\/FI|test-windows-write|FAIL_RECOVERY)/i.test(arg)), false);
	for (const arg of ['/MT', '/std:c++17', '/Fe' + target, '/Fo' + target + '.obj', 'bcrypt.lib', 'advapi32.lib']) {
		assert.ok(compiler.args.includes(arg));
	}
	commands.length = 0;
	assert.throws(() => compileWindows(target, mock('', environment), host), /Build Tools/);
	assert.throws(() => compileWindows(target, mock(installation, environment.replace('x64', 'arm64')), host), /Incomplete/);
	assert.throws(() => compileWindows(target, mock(installation, environment.replace('LIB=', 'MISSING=')), host), /Incomplete/);
	assert.ok(!commands.some(({ program }) => program.endsWith('cl.exe')));
});

test('the core Windows job builds the helper and runs the native suites after compiling their TypeScript', async () => {
	const core = load(await readFile(new URL('.github/workflows/ai-ci.yml', source), 'utf8')).jobs.core;
	const commands = core.steps.filter(step => step.if === `runner.os == 'Windows'`).map(step => step.run);
	const index = commands.indexOf('npm run test:ai:index:unit');
	const compile = commands.indexOf('npm run build:ai:file');
	const files = commands.findIndex(cmd => cmd.includes('nativeFileWindows.test.js'));
	assert.ok(index !== -1 && compile > index && files > compile);
	assert.match(commands[files], /nativeFile\.test\.js/);
	assert.match(commands[files], /--fail-zero --forbid-pending .*nativeFileWindows\.test\.js/);
	assert.match(commands[files], /--forbid-pending .*windowsFilePath\.test\.js/);
	assert.match(commands[files], /\$LASTEXITCODE -ne 0/);
});

test('workflow inspects the helper before Inno and cross-checks its digest and signatures after packaging', () => {
	const helper = steps.find(step => step.id === 'helper');
	assert.match(helper.run, /tsgo\.cmd --project test\/unit\/ai\/tsconfig\.json/);
	assert.match(helper.run, /--fail-zero --forbid-pending .*nativeFileWindows\.test\.js/);
	assert.ok(helper.run.indexOf('nativeFileWindows.test.js') < helper.run.indexOf('--helper-only'));
	assert.match(helper.run, /check-win32-internal\.mjs \$env:BUILD_SOURCEVERSION --helper-only/);
	assert.match(helper.run, /\$LASTEXITCODE -ne 0/);
	assert.match(helper.run, /\$helper\.arch -cne 'x64'/);
	assert.match(helper.run, /GITHUB_OUTPUT/);
	const evidence = steps.find(step => step.id === 'evidence');
	assert.equal(evidence.env.EXPECTED_HELPER_SHA256, '${{ steps.helper.outputs.sha256 }}');
	const inspect = evidence.run;
	assert.match(inspect, /node test\/integration\/ai-package\/check-win32-internal\.mjs \$env:BUILD_SOURCEVERSION/);
	assert.match(inspect, /\$LASTEXITCODE -ne 0/);
	assert.match(inspect, /\$report\.commit -cne \$env:GITHUB_SHA/);
	assert.match(inspect, /Get-AuthenticodeSignature -LiteralPath \$report\.client/);
	assert.match(inspect, /Get-AuthenticodeSignature -LiteralPath \$helper\.path/);
	assert.match(inspect, /Get-FileHash -LiteralPath \$helper\.path -Algorithm SHA256/);
	assert.match(inspect, /\$helperStatus -ne 'NotSigned' -or \$helperHash -cne \$helper\.sha256 -or \$helperHash -cne \$env:EXPECTED_HELPER_SHA256/);
	assert.match(inspect, /helper = \$helperStatus/);
	assert.match(inspect, /Get-AuthenticodeSignature -LiteralPath \$setup/);
	assert.match(inspect, /\$setupStatus -ne 'NotSigned'\) \{ throw/);
	assert.match(inspect, /Get-FileHash -LiteralPath \$setup -Algorithm SHA256/);
	assert.match(inspect, /\$sha256 -cne \$report\.sha256\) \{ throw/);
	assert.match(inspect, /installer = \$setupStatus/);
	assert.match(inspect, /releaseEligible = \$false/);
	assert.match(inspect, /\$sha256  VSCodeSetup\.exe/);
});

test('upload requires every build and evidence step to succeed, and selects exactly three files', () => {
	const last = steps.at(-1);
	assert.match(last.uses, /^actions\/upload-artifact@/);
	const ids = ['client', 'updater', 'helper', 'setup', 'evidence'];
	assert.deepEqual(steps.slice(-(ids.length + 1), -1).map(step => step.id), ids);
	assert.ok(steps.slice(0, -1).every(step => !step.if));
	assert.equal(last.if, ['success()', ...ids.map(id => 'steps.' + id + '.outcome == \'success\'')].join(' && '));
	assert.match(last.with.name, /win32-x64-user-internal-unsigned-/);
	assert.deepEqual(last.with.path.trim().split(/\r?\n/), [plan.setup, plan.setup + '.sha256', '.build/win32-x64/user-setup/internal-evidence.json']);
	assert.equal(last.with['include-hidden-files'], true);
	assert.equal(last.with['if-no-files-found'], 'error');
	assert.equal(last.with['retention-days'], 7);
});
