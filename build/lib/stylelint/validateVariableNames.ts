/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { readFileSync } from 'fs';
import path from 'path';

const RE_VAR_PROP = /var\(\s*(--([\w\-\.]+))/g;

let knownVariables: Set<string> | undefined;
function getKnownVariableNames() {
	if (!knownVariables) {
		const knownVariablesFileContent = readFileSync(path.join(import.meta.dirname, './vscode-known-variables.json'), 'utf8').toString();
		const knownVariablesInfo = JSON.parse(knownVariablesFileContent);
		knownVariables = new Set([...knownVariablesInfo.colors, ...knownVariablesInfo.others, ...(knownVariablesInfo.sizes || [])] as string[]);
	}
	return knownVariables;
}

const iconVariable = /^--vscode-icon-.+-(content|font-family)$/;

export interface IValidator {
	(value: string, report: (message: string) => void): void;
}

function declaredVariables(stylesheet: string): string[] {
	const declarations = stylesheet.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(?:^|[;{])\s*(--[\w.-]+)\s*:/gm);
	return Array.from(declarations, match => match[1]);
}

// These components inherit custom properties from a host rendered by another
// module. Import just the host rule, never the entire stylesheet or a prefix.
const studioHosts = [
	{
		consumer: /^(?:(?:aiChat|aiContextView|aiDiffApply|studioShell)\/browser|chat\/browser\/(?:widget|chatManagement))\/media\/[^/]+\.css$/,
		file: 'studioShell/browser/media/studioShell.css', selector: '.monaco-workbench',
	},
	{
		consumer: /^(?:aiChat\/browser\/media\/studio(?:BackgroundTasks|DeleteApproval|ExecutionControls)|chat\/browser\/widget\/media\/studio(?:DraftRemoval|PdfSelection))\.css$/,
		file: 'aiChat/browser/media/studioWorkspace.css', selector: '.monaco-workbench .studio-chat-editor',
	},
	{
		consumer: /^aiChat\/browser\/media\/studioSessionWorktree\.css$/,
		file: 'aiChat/browser/media/studioNavigation.css', selector: '.monaco-workbench .studio-session-navigation.studio-navigation-v2',
	},
	{
		consumer: /^studioShell\/browser\/media\/studioPagingRun\.css$/,
		file: 'studioShell/browser/media/studioComparison.css', selector: '.studio-comparison',
	},
];

const hostVariables = new Map<string, string[]>();
function inheritedVariables(relativePath: string): string[] {
	const prefix = 'src/vs/workbench/contrib/';
	const normalized = relativePath.replaceAll('\\', '/');
	if (!normalized.startsWith(prefix)) { return []; }
	const file = normalized.slice(prefix.length);
	const names: string[] = [];
	for (const host of studioHosts) {
		if (!host.consumer.test(file) || file === host.file) { continue; }
		let declared = hostVariables.get(host.file);
		if (!declared) {
			const css = readFileSync(path.join(import.meta.dirname, '../../..', prefix, host.file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
			const rule = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g)).find(match => match[1].trim() === host.selector);
			declared = declaredVariables(rule?.[2] ?? '');
			hostVariables.set(host.file, declared);
		}
		names.push(...declared);
	}
	return names;
}

export function getVariableNameValidator(stylesheet = '', relativePath = ''): IValidator {
	const allVariables = new Set([...getKnownVariableNames(), ...declaredVariables(stylesheet), ...inheritedVariables(relativePath)]);
	return (value: string, report: (unknwnVariable: string) => void) => {
		RE_VAR_PROP.lastIndex = 0; // reset lastIndex just to be sure
		let match;
		while (match = RE_VAR_PROP.exec(value)) {
			const variableName = match[1];
			if (variableName && !allVariables.has(variableName) && !iconVariable.test(variableName)) {
				report(variableName);
			}
		}
	};
}

