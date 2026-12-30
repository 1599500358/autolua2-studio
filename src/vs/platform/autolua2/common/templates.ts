/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ProjectTemplateKind } from './autolua2TypesModel.js';

export interface TemplateFile {
  relativePath: string;
  content: string;
}

/**
 * Quote a user-provided value as a Lua 5.4 double-quoted string literal for generated template
 * source. Same escaping rules as `luaQuote` (common/luaString.ts) for ASCII/control characters,
 * but keeps non-ASCII characters (e.g. Chinese project names) readable instead of `\ddd` escapes;
 * raw UTF-8 bytes are valid inside Lua string literals.
 */
function luaTemplateString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === '"') {
      out += '\\"';
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (code < 0x20 || code === 0x7f) {
      out += '\\' + code.toString(10).padStart(3, '0');
    } else if (code >= 0xd800 && code <= 0xdfff) {
      out += '\u{fffd}'; // lone surrogate
    } else {
      out += ch;
    }
  }
  return out + '"';
}

/** Make a value safe for a single-line Lua `--` comment. */
function luaCommentText(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, ' ');
}

const DEFAULT_LUARC = JSON.stringify(
  {
    '$schema': 'https://raw.githubusercontent.com/LuaLS/vscode-lua/master/setting/schema.json',
    'runtime.version': 'Lua 5.4',
    'workspace.library': ['types'],
    'workspace.checkThirdParty': false,
    'diagnostics.globals': [
      'ROOT_DIR',
      'UI',
      'Ocr',
      'Http',
      'Log',
      'App',
      'json',
      'tickCount',
      'FloatController',
      'FindOrder',
      'KeyCode',
      'LayoutParamsFlag',
      'OnStop',
      'window',
    ],
  },
  null,
  2
);

const DEFAULT_IGNORE = `# AutoLua2 打包/下发忽略规则
.git
.vscode
.autolua2
types
.luarc.json
*.zip
*.apk
README.md
`;

const BASE_INIT_LUA = `-- AutoLua2 项目初始化脚本 (src/init.lua)

-- 引擎已内置 require 自动补全 (<mod>.lua / libs/<mod>.lua / <mod>/init.lua)
-- 如需强制使用 Android InputManager 注入（跳过 /dev/input 硬件通道），可取消下一行注释：
-- if type(useHardwareInput) == "function" then pcall(useHardwareInput, false) end
`;

const MLN_UI_MAIN = `-- AutoLua2 MLN Lite 配置界面 (ui/main.lua)
-- 修改后实时写入 <project>/res/config.json

local extra = window:getExtra()
local resDir = (extra and extra:get("RESOURCE_DIR")) or ""
if resDir ~= "" and resDir:sub(-1) ~= "/" then
    resDir = resDir .. "/"
end
local configPath = resDir .. "config.json"

local config = {
    enabled = "true",
    delayMs = "1000",
    remark = "",
}

local function loadConfig()
    if not (io and io.open) then return end
    local f = io.open(configPath, "r")
    if not f then return end
    local raw = f:read("*a")
    f:close()
    if type(raw) ~= "string" or raw == "" then return end
    local ok, parsed = pcall(json.decode, raw)
    if ok and type(parsed) == "table" then
        for k, v in pairs(parsed) do
            config[k] = v
        end
    end
end

local statusLabel
local function saveConfig(msg)
    if io and io.open then
        local f = io.open(configPath, "w")
        if f then
            local ok, text = pcall(json.encode, config, true)
            if ok and type(text) == "string" then
                f:write(text .. "\\n")
            end
            f:close()
            if statusLabel then statusLabel:text(ok and (msg or "配置已保存") or "配置序列化失败") end
            return
        end
    end
    if statusLabel then statusLabel:text("提示：当前处于预览模式，未写入本地文件") end
end

loadConfig()

local scroll = ScrollView(true)
scroll:width(MeasurementType.MATCH_PARENT):height(MeasurementType.MATCH_PARENT):bgColor(Color(245, 246, 250, 1))
local container = LinearLayout(LinearType.VERTICAL)
container:width(MeasurementType.MATCH_PARENT):height(MeasurementType.WRAP_CONTENT):padding(16, 16, 16, 24)
scroll:addView(container)

local title = Label():text("脚本配置"):fontSize(22):textColor(Color(40, 44, 52, 1)):textAlign(TextAlign.CENTER)
title:width(MeasurementType.MATCH_PARENT):marginBottom(6)
container:addView(title)

statusLabel = Label():text("配置已就绪，点击底部「启动」运行"):fontSize(12):textColor(Color(120, 125, 135, 1)):textAlign(TextAlign.CENTER)
statusLabel:width(MeasurementType.MATCH_PARENT):marginBottom(16)
container:addView(statusLabel)

local row = LinearLayout(LinearType.HORIZONTAL)
row:width(MeasurementType.MATCH_PARENT):height(44):marginBottom(12)
local lbl = Label():text("启用主循环"):fontSize(15):weight(1):setGravity(Gravity.CENTER_VERTICAL)
local sw = Switch()
sw:setOn(config.enabled == "true")
sw:setSwitchChangedCallback(function(isOn)
    config.enabled = isOn and "true" or "false"
    saveConfig("已更新主循环开关")
end)
row:addView(lbl):addView(sw)
container:addView(row)

local inputLbl = Label():text("循环间隔 (ms)"):fontSize(13):textColor(Color(100, 105, 115, 1)):marginBottom(4)
container:addView(inputLbl)
local delayInput = EditTextView()
delayInput:width(MeasurementType.MATCH_PARENT):height(42):bgColor(Color(255, 255, 255, 1)):cornerRadius(6):padding(10, 6, 10, 6)
delayInput:text(config.delayMs)
delayInput:setDidChangingCallback(function(txt)
    config.delayMs = tostring(txt or "1000")
    saveConfig("已更新间隔")
end)
container:addView(delayInput)

local remarkLbl = Label():text("备注"):fontSize(13):textColor(Color(100, 105, 115, 1)):marginTop(12):marginBottom(4)
container:addView(remarkLbl)
local remarkInput = EditTextView()
remarkInput:width(MeasurementType.MATCH_PARENT):height(42):bgColor(Color(255, 255, 255, 1)):cornerRadius(6):padding(10, 6, 10, 6)
remarkInput:placeholder("可选备注"):text(config.remark)
remarkInput:setDidChangingCallback(function(txt)
    config.remark = tostring(txt or "")
    saveConfig("已更新备注")
end)
container:addView(remarkInput)

window:addView(scroll)
`;

const LAZYMAN_MAIN = `-- 懒人精灵兼容模板 (src/main.lua)
-- 提示：引擎已内置平滑且可中断的 swipe(x1, y1, x2, y2, durMs)，可直接调用。

-- 将懒人精灵多点找色表转换为 AutoLua2 findFeature 调用
local function mFindMultiColor(desc, doTap)
    local name, x1, y1, x2, y2, firstColor, offsets, _, sim = table.unpack(desc)
    local parts = { "0|0|" .. firstColor }
    if type(offsets) == "string" and offsets ~= "" then
        local tokens = {}
        for tok in offsets:gmatch("[^|]+") do tokens[#tokens + 1] = tok end
        for i = 1, #tokens - 2, 3 do
            parts[#parts + 1] = tokens[i] .. "|" .. tokens[i + 1] .. "|" .. tokens[i + 2]
        end
    end
    local feature = table.concat(parts, ",")
    local x, y = findFeature(x1, y1, x2, y2, feature, sim or 0.9, FindOrder.LEFT_RIGHT_UP_DOWN)
    if x ~= -1 then
        print("命中特征:", name, x, y)
        if doTap ~= false then tap(x, y) end
        return true, x, y
    end
    return false, -1, -1
end

local w, h = getBaseSize()
print("屏幕基础分辨率:", w, h)
if UI then pcall(function() UI:showToast("脚本启动 " .. w .. "x" .. h, 0) end) end

-- 运行时弹出配置页（需配合新版 AutoLua2 的 UI:openProjectUi）
if UI then
    local reqId = tostring(os.time())
    local okOpen, status = pcall(function() return UI:openProjectUi(reqId) end)
    if okOpen and status == "opened" then
        while true do
            local okWait, res = pcall(function() return UI:takeSignal("project_ui_result_" .. reqId, 1500) end)
            if not okWait or res == "cancel" then error("interrupt") end
            if res == "ok" then break end
            sleep(1)
        end
    end
end

-- 示例特征（可使用 AutoLua2 Studio 图色助手直接生成并插入）
local sampleBtn = { "示例按钮", 0, 0, math.max(0, w - 1), math.max(0, h - 1), "FFFFFF-101010", "5|0|FFFFFF-101010", 0, 0.9 }

while true do
    if isChangeDirection() then resetScreen(0, 0) end
    local hit = mFindMultiColor(sampleBtn, false)
    if hit then
        print("检测到示例颜色")
    end
    sleep(1500)
end
`;

export function buildProjectTemplate(
  kind: ProjectTemplateKind,
  name: string,
  version: string,
  description: string
): TemplateFile[] {
  const pkgJson = JSON.stringify(
    {
      name,
      version,
      description: description || `${name} AutoLua2 自动化脚本`,
      initEntry: 'src/init.lua',
      mainEntry: 'src/main.lua',
      uiEntry: 'ui/main.lua',
      preloadEntry: 'ui/init.lua',
    },
    null,
    2
  );

  const files: TemplateFile[] = [
    { relativePath: 'package.json', content: `${pkgJson}\n` },
    { relativePath: '.luarc.json', content: `${DEFAULT_LUARC}\n` },
    { relativePath: '.autoluaignore', content: DEFAULT_IGNORE },
    { relativePath: 'src/init.lua', content: BASE_INIT_LUA },
    { relativePath: 'ui/init.lua', content: '-- MLN Lite 界面预加载脚本 (ui/init.lua)\n' },
    { relativePath: 'res/config.json', content: '{\n  "enabled": "true",\n  "delayMs": "1000",\n  "remark": ""\n}\n' },
  ];

  const commentName = luaCommentText(name);
  if (kind === 'blank') {
    files.push(
      {
        relativePath: 'src/main.lua',
        content: `-- ${commentName} 主脚本 (src/main.lua)\nlocal w, h = getBaseSize()\nprint("Hello AutoLua2!", w, h)\nif UI then pcall(function() UI:showToast("Hello AutoLua2!", 0) end) end\n\nwhile true do\n    if isChangeDirection() then resetScreen(0, 0) end\n    local c = getColor(0, 0)\n    print(string.format("pixel(0,0) = 0x%06X", c))\n    sleep(2000)\nend\n`,
      },
      {
        relativePath: 'ui/main.lua',
        content: `-- ${commentName} 配置界面 (ui/main.lua)\nlocal lbl = Label():text(${luaTemplateString(name)}):fontSize(20):textAlign(TextAlign.CENTER)\nlbl:width(MeasurementType.MATCH_PARENT):marginTop(40)\nwindow:addView(lbl)\n`,
      }
    );
  } else if (kind === 'mln-ui') {
    files.push(
      {
        relativePath: 'src/main.lua',
        content: `-- ${commentName} 主脚本 (src/main.lua)\nlocal function loadConfig()\n    local cfg = { enabled = "true", delayMs = "1000", remark = "" }\n    local ok, raw = pcall(loadresource, "config.json")\n    if ok and type(raw) == "string" and raw ~= "" then\n        local dok, parsed = pcall(json.decode, raw)\n        if dok and type(parsed) == "table" then\n            for k, v in pairs(parsed) do cfg[k] = v end\n        end\n    end\n    return cfg\nend\n\nlocal cfg = loadConfig()\nlocal delayMs = tonumber(cfg.delayMs) or 1000\nprint("配置已加载: enabled=" .. tostring(cfg.enabled) .. ", delayMs=" .. delayMs)\nif UI then pcall(function() UI:showToast(${luaTemplateString(`${name} 已启动`)}, 0) end) end\n\nwhile tostring(cfg.enabled) == "true" do\n    if isChangeDirection() then resetScreen(0, 0) end\n    print("运行中...", os.date("%H:%M:%S"))\n    sleep(delayMs)\nend\nprint("主循环未启用，脚本退出")\n`,
      },
      { relativePath: 'ui/main.lua', content: MLN_UI_MAIN }
    );
  } else {
    files.push(
      { relativePath: 'src/main.lua', content: LAZYMAN_MAIN },
      { relativePath: 'ui/main.lua', content: MLN_UI_MAIN }
    );
  }

  return files;
}
