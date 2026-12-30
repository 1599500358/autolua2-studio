/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Quote an arbitrary JS string as a Lua 5.4 double-quoted string literal.
 *
 * Unlike `JSON.stringify`, this never emits `\uXXXX` (invalid in Lua). The string is
 * UTF-8 encoded and every byte that is not printable ASCII is written as a `\ddd`
 * decimal escape, so the result is valid Lua for any input (including control
 * characters and lone surrogates, which are replaced by U+FFFD by the encoder).
 */
export function luaQuote(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let out = '"';
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		switch (b) {
			case 0x5c: out += '\\\\'; break; // backslash
			case 0x22: out += '\\"'; break; // double quote
			case 0x0a: out += '\\n'; break;
			case 0x0d: out += '\\r'; break;
			case 0x09: out += '\\t'; break;
			default:
				if (b >= 0x20 && b < 0x7f) {
					out += String.fromCharCode(b);
				} else {
					// Always 3 digits so a following digit is never absorbed into the escape.
					out += '\\' + b.toString(10).padStart(3, '0');
				}
		}
	}
	return out + '"';
}
