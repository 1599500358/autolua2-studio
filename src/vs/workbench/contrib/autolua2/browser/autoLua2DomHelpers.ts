/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode } from '../../../../base/browser/dom.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';

/** Minimal disposable sink, satisfied by `DisposableStore` (e.g. a pane's `this._store`). */
export type IAl2DisposableSink = Pick<DisposableStore, 'add'>;

export interface IAl2ButtonOptions {
	/** Codicon id without the `codicon-` prefix, rendered before the label. */
	readonly icon?: string;
	/** Extra selector classes, e.g. `'.primary'` or `'.xs.danger'`. */
	readonly cls?: string;
	readonly title?: string;
}

/**
 * Creates an `al2-btn` button whose click listener is tracked by `disposables`
 * (shared by the AutoLua2 editor panes instead of raw `addEventListener`).
 */
export function createAl2Button(
	parent: HTMLElement,
	disposables: IAl2DisposableSink,
	label: string,
	onClick: (e: MouseEvent) => void,
	options?: IAl2ButtonOptions,
): HTMLButtonElement {
	const btn = append(parent, $(`button.al2-btn${options?.cls ?? ''}`)) as HTMLButtonElement;
	if (options?.title) {
		btn.title = options.title;
	}
	if (options?.icon) {
		append(btn, $(`span.codicon.codicon-${options.icon}`));
		append(btn, $('span')).textContent = label;
	} else {
		btn.textContent = label;
	}
	disposables.add(addDisposableListener(btn, 'click', onClick));
	return btn;
}

export interface IAl2SelectOption {
	readonly value: string;
	readonly label: string;
}

/**
 * Replaces the options of a `<select>`. When `options` is empty and `emptyLabel` is given, a single
 * placeholder option with an empty value is added. Returns the value that ended up selected:
 * `preferred` when it exists in `options`, otherwise the first option (or `''`).
 */
export function fillSelectOptions(select: HTMLSelectElement, options: readonly IAl2SelectOption[], preferred?: string, emptyLabel?: string): string {
	clearNode(select);
	for (const o of options) {
		const opt = append(select, $('option', { value: o.value })) as HTMLOptionElement;
		opt.textContent = o.label;
	}
	if (options.length === 0) {
		if (emptyLabel !== undefined) {
			append(select, $('option', { value: '' })).textContent = emptyLabel;
		}
		select.value = '';
		return '';
	}
	const target = preferred !== undefined && options.some(o => o.value === preferred) ? preferred : options[0].value;
	select.value = target;
	return target;
}

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
