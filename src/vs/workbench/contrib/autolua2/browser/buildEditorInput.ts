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

export interface IBuildEditorOpenRequest {
	readonly projectRoot?: string;
}

export class BuildEditorInput extends EditorInput {

	static readonly ID = 'workbench.editors.autolua2.buildEditor';
	static readonly RESOURCE = URI.from({ scheme: 'autolua2', authority: 'build-apk', path: '/standalone' });

	pendingRequest: IBuildEditorOpenRequest | undefined;

	override get typeId(): string {
		return BuildEditorInput.ID;
	}

	override get resource(): URI {
		return BuildEditorInput.RESOURCE;
	}

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton;
	}

	override getName(): string {
		return localize('autolua2.buildEditor.title', "AutoLua2 打包独立 APK");
	}

	override getDescription(): string {
		return localize('autolua2.buildEditor.desc', "配置 package.json 并构建 Standalone APK");
	}

	override getIcon(): ThemeIcon {
		return Codicon.package;
	}

	override matches(otherInput: unknown): boolean {
		return otherInput instanceof BuildEditorInput;
	}
}
