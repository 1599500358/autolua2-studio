/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { EditorInputCapabilities, GroupIdentifier, IRevertOptions, ISaveOptions, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';

export interface IUiDesignerOpenRequest {
	readonly projectRoot?: string;
}

/** Implemented by the UI designer pane while it is showing this input. */
export interface IUiDesignerSaveDelegate {
	/** Persists the edited ui.json; resolves `true` on success. */
	save(): Promise<boolean>;
	/** Discards unsaved edits (e.g. "Don't Save" on close). */
	revert(): Promise<void>;
}

export class UiDesignerEditorInput extends EditorInput {

	static readonly ID = 'workbench.editors.autolua2.uiDesigner';
	static readonly RESOURCE = URI.from({ scheme: 'autolua2', authority: 'ui-designer', path: '/form' });

	pendingRequest: IUiDesignerOpenRequest | undefined;

	private dirty = false;
	private delegate: IUiDesignerSaveDelegate | undefined;

	override get typeId(): string {
		return UiDesignerEditorInput.ID;
	}

	override get resource(): URI {
		return UiDesignerEditorInput.RESOURCE;
	}

	override get capabilities(): EditorInputCapabilities {
		// Not Readonly: the designer edits ui.json, so the workbench must track dirty state and offer save on close.
		return EditorInputCapabilities.Singleton;
	}

	setSaveDelegate(delegate: IUiDesignerSaveDelegate | undefined): void {
		this.delegate = delegate;
	}

	setDirty(dirty: boolean): void {
		if (this.dirty !== dirty) {
			this.dirty = dirty;
			this._onDidChangeDirty.fire();
		}
	}

	override isDirty(): boolean {
		return this.dirty;
	}

	override async save(_group: GroupIdentifier, _options?: ISaveOptions): Promise<EditorInput | IUntypedEditorInput | undefined> {
		if (!this.dirty) {
			return this;
		}
		if (!this.delegate) {
			return undefined;
		}
		const ok = await this.delegate.save();
		return ok ? this : undefined;
	}

	override async revert(_group: GroupIdentifier, _options?: IRevertOptions): Promise<void> {
		if (this.delegate) {
			await this.delegate.revert();
		}
		this.setDirty(false);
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

	override dispose(): void {
		this.delegate = undefined;
		super.dispose();
	}
}
