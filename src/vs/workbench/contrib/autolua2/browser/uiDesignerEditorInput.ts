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

export interface IUiDesignerOpenRequest {
	readonly projectRoot?: string;
}

export class UiDesignerEditorInput extends EditorInput {

	static readonly ID = 'workbench.editors.autolua2.uiDesigner';
	static readonly RESOURCE = URI.from({ scheme: 'autolua2', authority: 'ui-designer', path: '/form' });

	pendingRequest: IUiDesignerOpenRequest | undefined;

	override get typeId(): string {
		return UiDesignerEditorInput.ID;
	}

	override get resource(): URI {
		return UiDesignerEditorInput.RESOURCE;
	}

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton;
	}

	override getName(): string {
		return localize('autolua2.uiDesigner.title', "AutoLua2 声明式 UI 预览");
	}

	override getDescription(): string {
		return localize('autolua2.uiDesigner.desc', "编辑与实时预览 ui.json 配置表单");
	}

	override getIcon(): ThemeIcon {
		return Codicon.layout;
	}

	override matches(otherInput: unknown): boolean {
		return otherInput instanceof UiDesignerEditorInput;
	}
}
