/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
export const DBG_RESOURCE_PREFIX = '__autolua2_dbg__/';

export interface LuaBreakpointSpec {
  line: number;
  condition?: string;
}

export type BreakpointMap = Record<string, LuaBreakpointSpec[]>;

export interface PausedVariable {
  name: string;
  value: string;
  type: string;
}

export interface PausedFrame {
  id: number;
  name: string;
  source: string;
  line: number;
  locals: PausedVariable[];
  upvalues: PausedVariable[];
}

export interface PausedPayload {
  seq: number;
  reason: 'breakpoint' | 'step' | 'entry' | 'pause';
  frames: PausedFrame[];
}

function normalizeEntryForLoadfile(entry: string): string {
  const norm = entry.replace(/\\/g, '/').trim().replace(/^\.\//, '');
  return norm.startsWith('src/') ? norm.slice(4) : norm;
}

export function buildLuaEntrySnippet(options?: { initEntry?: string; mainEntry?: string }): string {
  const rawInit = options?.initEntry === undefined ? 'src/init.lua' : options.initEntry;
  const initFile = rawInit.trim() ? normalizeEntryForLoadfile(rawInit) : '';
  const mainFile = normalizeEntryForLoadfile(options?.mainEntry?.trim() || 'src/main.lua') || 'main.lua';
  if (initFile && initFile !== mainFile) {
    return `do
  local okInit, fnInit = pcall(loadfile, ${JSON.stringify(initFile)})
  if okInit and type(fnInit) == "function" then fnInit() end
  loadfile(${JSON.stringify(mainFile)})()
end`;
  }
  return `loadfile(${JSON.stringify(mainFile)})()`;
}

export interface LuaDebugBuildOptions {
  mode: 'project' | 'file';
  initEntry?: string;
  mainEntry?: string;
  fileCode?: string;
  fileChunkName?: string;
  enableBreakpoints: boolean;
  stopOnEntry: boolean;
  breakpoints: BreakpointMap;
}

export function buildLuaDebugPayload(options: LuaDebugBuildOptions): { code: string; debugBootstrap?: string } {
  const hasAnyBp = Object.values(options.breakpoints).some((list) => list.length > 0);
  const entrySnippet =
    options.mode === 'project'
      ? buildLuaEntrySnippet({ initEntry: options.initEntry, mainEntry: options.mainEntry })
      : `do
  local __src = ${JSON.stringify(options.fileCode ?? '')}
  local __chunk, __err = load(__src, ${JSON.stringify(options.fileChunkName ?? 'main.lua')}, "t")
  if not __chunk then error(__err) end
  __chunk()
end`;

  if (!options.enableBreakpoints || (!hasAnyBp && !options.stopOnEntry)) {
    return { code: entrySnippet };
  }

  // Encode breakpoints table as a Lua literal so the hook needs no JSON parser for startup.
  const bpLines: string[] = [];
  for (const [fileKey, list] of Object.entries(options.breakpoints)) {
    if (list.length === 0) continue;
    const entries = list.map((bp) => {
      const cond = bp.condition ? JSON.stringify(bp.condition) : 'true';
      return `[${bp.line}] = ${cond}`;
    });
    bpLines.push(`[${JSON.stringify(fileKey.toLowerCase())}] = { ${entries.join(', ')} }`);
  }
  const bpLuaLiteral = `{ ${bpLines.join(', ')} }`;

  // Pure Lua 5.4.7 remote debugger using debug.sethook + loadresource("__autolua2_dbg__/...").
  // Replies from the VS Code adapter are plain line-oriented commands:
  //   c                 -> continue
  //   n                 -> step over
  //   s                 -> step into
  //   o                 -> step out
  //   q                 -> stop (raises "interrupt")
  //   e:<frameId>:<lua> -> evaluate expression in frame & wait again
  //   b:<luaTable>      -> replace breakpoints map & wait again
  const hookScript = `do
  if type(debug) == "table" and type(debug.sethook) == "function" and type(loadresource) == "function" then
    local dbg = debug
    local rawLoadRes = loadresource
    local bps = ${bpLuaLiteral}
    local stepMode = ${options.stopOnEntry ? '"entry"' : 'nil'}
    local stepDepth = 0
    local inHook = false
    local seq = 0
    local prefix = "${DBG_RESOURCE_PREFIX}"

    local function normSrc(s)
      if type(s) ~= "string" then return "" end
      s = s:gsub("^@", ""):gsub("\\\\", "/")
      s = s:gsub("^.*/src/", "")
      return s:lower()
    end

    local function esc(s)
      s = tostring(s or "")
      if #s > 200 then s = s:sub(1, 200) .. "..." end
      s = s:gsub("\\\\", "\\\\\\\\"):gsub('"', '\\\\"'):gsub("\\r", "\\\\r"):gsub("\\n", "\\\\n"):gsub("\\t", "\\\\t")
      s = s:gsub("[%z\\1-\\31]", function(c) return string.format("\\\\u%04x", string.byte(c)) end)
      return '"' .. s .. '"'
    end

    local function fmtVal(v)
      local t = type(v)
      if t == "string" then return '"' .. v:sub(1, 160) .. (#v > 160 and '..."' or '"') end
      if t == "table" then
        local parts, n = {}, 0
        for k, val in pairs(v) do
          n = n + 1
          if n > 8 then parts[#parts + 1] = "..."; break end
          parts[#parts + 1] = tostring(k) .. "=" .. tostring(val)
        end
        return "{" .. table.concat(parts, ", ") .. "}"
      end
      return tostring(v)
    end

    local function stackDepth()
      local d = 0
      while dbg.getinfo(d + 3, "f") do d = d + 1 end
      return d
    end

    local function captureEnv(level)
      local vars = {}
      local i = 1
      while true do
        local k, v = dbg.getlocal(level, i)
        if not k then break end
        if k:sub(1, 1) ~= "(" then vars[k] = v end
        i = i + 1
      end
      local info = dbg.getinfo(level, "f")
      if info and info.func then
        local u = 1
        while true do
          local k, v = dbg.getupvalue(info.func, u)
          if not k then break end
          if vars[k] == nil then vars[k] = v end
          u = u + 1
        end
      end
      return setmetatable(vars, { __index = _G })
    end

    local function evalInFrame(frameIdx, expr)
      local env = captureEnv(frameIdx + 5)
      local fn, err = load("return " .. expr, "=(eval)", "t", env)
      if not fn then
        fn, err = load(expr, "=(eval)", "t", env)
      end
      if not fn then return false, tostring(err) end
      local ok, res = pcall(fn)
      if not ok then return false, tostring(res) end
      return true, fmtVal(res)
    end

    local function hasBreakpoint(srcKey, line)
      local fileMap = bps[srcKey]
      if not fileMap then
        local base = srcKey:match("([^/]+)$")
        if base then fileMap = bps[base] end
      end
      if not fileMap then return false end
      local cond = fileMap[line]
      if not cond then return false end
      if cond == true then return true end
      local ok, res = pcall(function()
        local fn = load("return " .. cond, "=(cond)", "t", captureEnv(5))
        return fn and fn()
      end)
      return ok and (res == true or (res ~= false and res ~= nil))
    end

    local function encodeFrames(reason)
      local frames = {}
      local idx = 0
      while idx < 12 do
        local info = dbg.getinfo(idx + 4, "nSlf")
        if not info then break end
        local src = info.source or info.short_src or ""
        src = src:gsub("^@", ""):gsub("\\\\", "/")
        if src ~= "bootstrap" and src ~= "debug_bootstrap" and not src:find("=(eval)", 1, true) then
          local locals, upvals = {}, {}
          local li = 1
          while li <= 40 do
            local k, v = dbg.getlocal(idx + 4, li)
            if not k then break end
            if k:sub(1, 1) ~= "(" then
              locals[#locals + 1] = '{"name":' .. esc(k) .. ',"value":' .. esc(fmtVal(v)) .. ',"type":' .. esc(type(v)) .. '}'
            end
            li = li + 1
          end
          if info.func then
            local ui = 1
            while ui <= 30 do
              local k, v = dbg.getupvalue(info.func, ui)
              if not k then break end
              if k ~= "_ENV" then
                upvals[#upvals + 1] = '{"name":' .. esc(k) .. ',"value":' .. esc(fmtVal(v)) .. ',"type":' .. esc(type(v)) .. '}'
              end
              ui = ui + 1
            end
          end
          local fname = info.name or (info.what == "main" and "<main>" or "<anonymous>")
          frames[#frames + 1] = '{"id":' .. idx .. ',"name":' .. esc(fname) .. ',"source":' .. esc(src) .. ',"line":' .. (info.currentline or 0) .. ',"locals":[' .. table.concat(locals, ",") .. '],"upvalues":[' .. table.concat(upvals, ",") .. ']}'
        end
        idx = idx + 1
      end
      seq = seq + 1
      return '{"seq":' .. seq .. ',"reason":' .. esc(reason) .. ',"frames":[' .. table.concat(frames, ",") .. ']}'
    end

    local function pauseAndWait(reason)
      local payload = encodeFrames(reason)
      local ok, cmd = pcall(rawLoadRes, prefix .. "pause:" .. payload)
      while true do
        if not ok or type(cmd) ~= "string" or cmd == "" or cmd == "q" then
          dbg.sethook()
          error("interrupt")
        elseif cmd == "c" then
          stepMode = nil
          return
        elseif cmd == "n" then
          stepMode = "over"
          stepDepth = stackDepth()
          return
        elseif cmd == "s" then
          stepMode = "into"
          return
        elseif cmd == "o" then
          stepMode = "out"
          stepDepth = stackDepth()
          return
        elseif cmd:sub(1, 2) == "b:" then
          local fn = load("return " .. cmd:sub(3), "=(bp)", "t", {})
          if fn then
            local bok, tbl = pcall(fn)
            if bok and type(tbl) == "table" then bps = tbl end
          end
          ok, cmd = pcall(rawLoadRes, prefix .. "wait:" .. seq)
        elseif cmd:sub(1, 2) == "e:" then
          local fid, expr = cmd:match("^e:(%d+):(.*)$")
          local eok, eres = evalInFrame(tonumber(fid) or 0, expr or "")
          local body = '{"seq":' .. seq .. ',"ok":' .. (eok and "true" or "false") .. ',"result":' .. esc(eres) .. '}'
          ok, cmd = pcall(rawLoadRes, prefix .. "eval:" .. body)
        else
          stepMode = nil
          return
        end
      end
    end

    local function hook(_, line)
      if inHook or not line or line <= 0 then return end
      inHook = true
      local info = dbg.getinfo(2, "S")
      local rawSrc = info and info.source or ""
      if rawSrc == "bootstrap" or rawSrc == "debug_bootstrap" or rawSrc == "=[C]" or rawSrc:sub(1, 2) == "=(" then
        inHook = false
        return
      end
      local srcKey = normSrc(rawSrc)
      local reason = nil
      if stepMode == "entry" then
        reason = "entry"
      elseif stepMode == "into" then
        reason = "step"
      elseif stepMode == "over" then
        if stackDepth() <= stepDepth then reason = "step" end
      elseif stepMode == "out" then
        if stackDepth() < stepDepth then reason = "step" end
      elseif hasBreakpoint(srcKey, line) then
        reason = "breakpoint"
      end
      if reason then
        local ok, err = pcall(pauseAndWait, reason)
        inHook = false
        if not ok then error(err) end
        return
      end
      inHook = false
    end

    dbg.sethook(hook, "l")
  end
end`;
  return { code: entrySnippet, debugBootstrap: hookScript };
}

export function buildLuaDebugBootstrap(options: LuaDebugBuildOptions): string {
  const { code, debugBootstrap } = buildLuaDebugPayload(options);
  return debugBootstrap ? `${debugBootstrap}\n${code}` : code;
}

export function serializeBreakpointsToLua(breakpoints: BreakpointMap): string {
  const parts: string[] = [];
  for (const [fileKey, list] of Object.entries(breakpoints)) {
    if (list.length === 0) continue;
    const entries = list.map((bp) => `[${bp.line}] = ${bp.condition ? JSON.stringify(bp.condition) : 'true'}`);
    parts.push(`[${JSON.stringify(fileKey.toLowerCase())}] = { ${entries.join(', ')} }`);
  }
  return `{ ${parts.join(', ')} }`;
}
