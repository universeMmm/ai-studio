/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../../src/vs/base/common/uri.js';
import { Registry } from '../../../src/vs/platform/registry/common/platform.js';
import { getIconsStyleSheet } from '../../../src/vs/platform/theme/browser/iconsStyleSheet.js';
import { ThemeTypeSelector } from '../../../src/vs/platform/theme/common/theme.js';
import { Extensions } from '../../../src/vs/platform/theme/common/themeService.js';
import { generateColorThemeCSS } from '../../../src/vs/workbench/services/themes/browser/colorThemeCss.js';
import { ColorThemeData } from '../../../src/vs/workbench/services/themes/common/colorThemeData.js';
import { ExtensionData } from '../../../src/vs/workbench/services/themes/common/workbenchThemeService.js';
import studioLight from '../../../extensions/theme-defaults/themes/studio-light.json';
import studioDark from '../../../extensions/theme-defaults/themes/studio-dark.json';
import hcLight from '../../../extensions/theme-defaults/themes/hc_light.json';
import hcDark from '../../../extensions/theme-defaults/themes/hc_black.json';
import lightModern from '../../../extensions/theme-defaults/themes/light_modern.json';
import darkModern from '../../../extensions/theme-defaults/themes/dark_modern.json';
import lightPlus from '../../../extensions/theme-defaults/themes/light_plus.json';
import darkPlus from '../../../extensions/theme-defaults/themes/dark_plus.json';
import lightVS from '../../../extensions/theme-defaults/themes/light_vs.json';
import darkVS from '../../../extensions/theme-defaults/themes/dark_vs.json';

const files = {
	'studio-light': studioLight, 'studio-dark': studioDark, hc_light: hcLight, hc_black: hcDark,
	light_modern: lightModern, dark_modern: darkModern, light_plus: lightPlus, dark_plus: darkPlus, light_vs: lightVS, dark_vs: darkVS,
};
const directory = '/extensions/theme-defaults/themes/';
const sources = new Map(Object.entries(files).map(([name, text]) => [directory + name + '.json', text]));
const themes = new Map();

// Resolve includes and defaults through the desktop's theme engine. Scoping
// variables to a nested .vs editor instead of the workbench root would
// override the composer's own background and button colors.
export async function installStudioTheme(root, store, dark, contrast = false) {
	const name = contrast ? dark ? 'hc_black' : 'hc_light' : dark ? 'studio-dark' : 'studio-light';
	const uiTheme = contrast ? dark ? ThemeTypeSelector.HC_BLACK : ThemeTypeSelector.HC_LIGHT
		: dark ? ThemeTypeSelector.VS_DARK : ThemeTypeSelector.VS;
	let theme = themes.get(name);
	if (!theme) {
		const path = directory + name + '.json';
		theme = ColorThemeData.fromExtensionTheme({ id: name, path, uiTheme }, URI.file(path), ExtensionData.fromName('vscode', 'theme-defaults', true));
		await theme.ensureLoaded({
			async readExtensionResource(uri) {
				if (!sources.has(uri.path)) { throw new Error('Unexpected color theme resource ' + uri.path); }
				return sources.get(uri.path);
			},
		});
		themes.set(name, theme);
	}
	const icons = store.add(getIconsStyleSheet(undefined));
	const css = generateColorThemeCSS(theme, '.monaco-workbench', Registry.as(Extensions.ThemingContribution).getThemingParticipants(), {});
	const style = document.head.appendChild(document.createElement('style'));
	style.textContent = icons.getCSS() + '\n' + css.code;
	store.add({ dispose() { style.remove(); } });
	root.classList.add('monaco-workbench', 'mac', 'studio-basic', 'disable-animations', ...theme.classNames);
	return theme;
}
