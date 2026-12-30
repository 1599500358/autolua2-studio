/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { EditorInputCapabilities } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';

export interface IColorAssistantOpenRequest {
	readonly deviceId?: string;
	readonly captureNow?: boolean;
	readonly parseSnippet?: string;
	readonly initialTab?: 'pick' | 'test' | 'ocr' | 'library';
}

export class ColorAssistantEditorInput extends EditorInput {

	static readonly ID = 'workbench.editors.autolua2.colorAssistant';
	static readonly RESOURCE = URI.from({ scheme: 'autolua2', authority: 'color-assistant', path: '/studio' });

	pendingRequest: IColorAssistantOpenRequest | undefined;

	override get typeId(): string {
		return ColorAssistantEditorInput.ID;
	}

	override get resource(): URI {
		return ColorAssistantEditorInput.RESOURCE;
	}

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton;
	}

	override getName(): string {
		return localize('autolua2.colorAssistant.title', "AutoLua2 图色助手");
	}

	override getDescription(): string {
		return localize('autolua2.colorAssistant.desc', "取色 / 找色 / 裁图 / 对比 / 反解析");
	}

	override getIcon(): ThemeIcon {
		return Codicon.symbolColor;
	}

	override matches(otherInput: unknown): boolean {
		return otherInput instanceof ColorAssistantEditorInput;
	}
}
