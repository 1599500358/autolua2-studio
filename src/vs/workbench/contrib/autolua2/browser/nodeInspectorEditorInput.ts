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

export interface INodeInspectorOpenRequest {
	readonly deviceId?: string;
	readonly captureNow?: boolean;
}

export class NodeInspectorEditorInput extends EditorInput {

	static readonly ID = 'workbench.editors.autolua2.nodeInspector';
	static readonly RESOURCE = URI.from({ scheme: 'autolua2', authority: 'node-inspector', path: '/hierarchy' });

	pendingRequest: INodeInspectorOpenRequest | undefined;

	override get typeId(): string {
		return NodeInspectorEditorInput.ID;
	}

	override get resource(): URI {
		return NodeInspectorEditorInput.RESOURCE;
	}

	override get capabilities(): EditorInputCapabilities {
		return EditorInputCapabilities.Readonly | EditorInputCapabilities.Singleton;
	}

	override getName(): string {
		return localize('autolua2.nodeInspector.title', "AutoLua2 节点检视器");
	}

	override getDescription(): string {
		return localize('autolua2.nodeInspector.desc', "UiAutomator 控件树与 UiSelector 生成");
	}

	override getIcon(): ThemeIcon {
		return Codicon.listTree;
	}

	override matches(otherInput: unknown): boolean {
		return otherInput instanceof NodeInspectorEditorInput;
	}
}
