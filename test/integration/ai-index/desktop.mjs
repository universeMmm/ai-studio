/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';

const root = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));

// Match scripts/code.{sh,bat}, passing the binary directly to Playwright.
export async function developmentElectronPath() {
	const product = JSON.parse(await fs.readFile(path.join(root, 'product.json'), 'utf8'));
	const executablePath = path.join(root, '.build/electron', process.platform === 'darwin'
		? `${product.nameLong}.app/Contents/MacOS/${product.nameShort}`
		: process.platform === 'win32' ? `${product.nameShort}.exe` : product.applicationName);
	await fs.access(executablePath);
	return executablePath;
}

export async function launchDesktop(workspace, profile, extensions, extraArgs = [], home) {
	const executablePath = await developmentElectronPath();
	const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !/(TOKEN|API_KEY|SECRET|PASSWORD)/i.test(key) && key !== 'ELECTRON_RUN_AS_NODE'));
	const background = env.VSCODE_TEST_BACKGROUND === '1';
	if (background) {
		// Never fall back to a visible launch with stale build output.
		for (const file of ['out/main.js', 'out/vs/platform/windows/electron-main/windowImpl.js']) {
			if (!(await fs.readFile(path.join(root, file), 'utf8')).includes('VSCODE_TEST_BACKGROUND')) {
				throw new Error('Rebuild the desktop client before running background tests.');
			}
		}
	}
	if (home) { env.HOME = env.USERPROFILE = await fs.realpath(home); }
	Object.assign(env, { NODE_ENV: 'development', VSCODE_DEV: '1', VSCODE_CLI: '1', ELECTRON_ENABLE_STACK_DUMPING: '1', ELECTRON_ENABLE_LOGGING: '1' });
	const app = await _electron.launch({ executablePath, cwd: root, env, timeout: 90000, args: [
		// Playwright quotes Windows arguments through cmd.exe. A directory ending
		// in a backslash would escape its closing quote. Use cwd + '.' as code.bat does.
		'.', ...(workspace ? [workspace] : ['--new-window']), ...extraArgs, '--disable-extension=vscode.vscode-api-tests', '--enable-smoke-test-driver',
		'--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--disable-updates',
		'--use-inmemory-secretstorage', '--user-data-dir=' + profile, '--extensions-dir=' + extensions,
	] });
	if (background) {
		try {
			const page = await app.firstWindow({ timeout: 45000 });
			const window = await app.browserWindow(page);
			if (await window.evaluate(w => w.isVisible() || w.isFocused() || w.isFocusable())) {
				throw new Error('Expected a hidden, non-focusable workbench.');
			}
			// Keyboard input and focus rings in the renderer only. The OS window
			// stays hidden and cannot become the active application.
			const cdp = await page.context().newCDPSession(page);
			await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
		} catch (error) {
			await app.close();
			throw error;
		}
	}
	return app;
}
