/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { registerSharedProcessRemoteService } from '../../ipc/electron-browser/services.js';
import { AUTOLUA2_CHANNEL_NAME, IAutoLua2BackendService } from '../common/autolua2.js';

registerSharedProcessRemoteService(IAutoLua2BackendService, AUTOLUA2_CHANNEL_NAME);
