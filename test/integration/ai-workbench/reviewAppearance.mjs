/*---------------------------------------------------------------------------------------------
 *  Copyright (c) AI Studio contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';

// Sample resolved sRGB text against stacked solid backgrounds. Let Chromium
// composite theme alpha, color-mix() and nested highlights. Antialiasing is
// excluded. This is a check of the named controls, not the entire window.
export async function reviewAppearance(root, selectors, interactive = 'button:enabled') {
	const values = await root.evaluate((container, { selectors, interactive }) => {
		const paint = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
		const luminance = () => {
			const [r, g, b] = [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3).map(c => {
				const v = c / 255;
				return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * r + 0.7152 * g + 0.0722 * b;
		};
		const fill = color => {
			paint.fillStyle = color;
			paint.fillRect(0, 0, 1, 1);
		};
		const contrast = el => {
			paint.clearRect(0, 0, 1, 1);
			const layers = [];
			for (let parent = el; parent; parent = parent.parentElement) {
				layers.unshift(getComputedStyle(parent).backgroundColor);
			}
			layers.forEach(fill);
			if (paint.getImageData(0, 0, 1, 1).data[3] !== 255) { throw new Error('Missing opaque background'); }
			const background = luminance();
			fill(getComputedStyle(el).color);
			const text = luminance();
			return (Math.max(background, text) + 0.05) / (Math.min(background, text) + 0.05);
		};
		const visible = selector => [...container.querySelectorAll(selector)].filter(el => el.getClientRects().length > 0);
		const buttons = visible(interactive);
		const shortest = Math.min(...buttons.map(button => button.getBoundingClientRect().height));
		const ratios = selectors.map(selector => {
			const nodes = visible(selector);
			if (!nodes.length) { throw new Error('No text for ' + selector); }
			return [selector, Math.floor(100 * Math.min(...nodes.map(contrast))) / 100];
		});
		return { shortest, contrast: Object.fromEntries(ratios) };
	}, { selectors, interactive });
	assert.ok(Number.isFinite(values.shortest) && values.shortest >= 28, JSON.stringify(values));
	for (const ratio of Object.values(values.contrast)) { assert.ok(ratio >= 4.5, JSON.stringify(values)); }
	return values;
}
