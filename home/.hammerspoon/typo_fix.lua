-- Typo-fix keys, in any app:
--   Ctrl+F        fixes the word at or just before the cursor
--   Ctrl+Shift+F  fixes every typo on the current line
-- Text is checked offline by harper-cli (home.nix) with the word list in
-- ~/.config/harper/dictionary.txt. The fix is pasted in place, so Cmd+Z undoes it.

local core = require("typo_fix_core")

local M = {}

-- Terminals use Ctrl+F themselves (shell forward-char, Neovim page down, less)
-- and WezTerm opens its search on Ctrl+Shift+F, so both keys pass through there.
local PASS_THROUGH = {
  ["com.github.wez.wezterm"] = true,
  ["com.apple.Terminal"] = true,
  ["com.googlecode.iterm2"] = true,
  ["com.mitchellh.ghostty"] = true,
  ["net.kovidgoyal.kitty"] = true,
  ["org.alacritty"] = true,
}

local HOME = os.getenv("HOME")
local DICTIONARY = HOME .. "/.config/harper/dictionary.txt"

-- Hammerspoon starts with launchd's PATH, which has no Nix profile in it.
local function harperPath()
  if M.harper then return M.harper end
  local candidates = {
    "/etc/profiles/per-user/" .. (os.getenv("USER") or "") .. "/bin/harper-cli",
    HOME .. "/.nix-profile/bin/harper-cli",
    "/run/current-system/sw/bin/harper-cli",
  }
  for _, p in ipairs(candidates) do
    if hs.fs.attributes(p) then return p end
  end
end

local function isWordChar(ch)
  return ch ~= nil and ch ~= "" and (ch:match("[%w']") ~= nil or ch:byte() >= 128)
end

local function focusedElement()
  local app = hs.application.frontmostApplication()
  if app then
    -- Electron apps such as Slack expose their text to Accessibility only
    -- after a client asks for it with this attribute.
    pcall(function()
      hs.axuielement.applicationElement(app):setAttributeValue("AXManualAccessibility", true)
    end)
  end
  local ok, el = pcall(function()
    return hs.axuielement.systemWideElement():attributeValue("AXFocusedUIElement")
  end)
  if ok then return el end
end

-- The character right after the cursor, when the app tells Accessibility.
local function charAfterCursor(el)
  if not el then return nil end
  local ok, ch = pcall(function()
    local range = el:attributeValue("AXSelectedTextRange")
    if not range or range.length ~= 0 then return nil end
    return el:parameterizedAttributeValue("AXStringForRange", { location = range.location, length = 1 })
  end)
  if ok then return ch end
end

local function selectedTextViaAX(el)
  if not el then return nil end
  local ok, text = pcall(function() return el:attributeValue("AXSelectedText") end)
  if ok and type(text) == "string" and text ~= "" then return text end
end

-- Copies the selection and calls back with it once the pasteboard changes,
-- or with nil after half a second (nothing selected, or copy not supported).
local function selectedTextViaCopy(callback)
  local before = hs.pasteboard.changeCount()
  hs.eventtap.keyStroke({ "cmd" }, "c", 0)
  local tries = 0
  local timer
  timer = hs.timer.doEvery(0.02, function()
    tries = tries + 1
    if hs.pasteboard.changeCount() ~= before then
      timer:stop()
      callback(hs.pasteboard.readString())
    elseif tries >= 25 then
      timer:stop()
      callback(nil)
    end
  end)
end

local busy = false

local function finish(saved, message)
  -- Put the earlier clipboard back, marked restored so clipboard managers
  -- such as Maccy do not add it to their history a second time.
  hs.timer.doAfter(0.3, function()
    busy = false
    if next(saved) then
      saved["org.nspasteboard.RestoredType"] = ""
      hs.pasteboard.writeAllData(saved)
    else
      hs.pasteboard.clearContents()
    end
  end)
  hs.alert.show(message, 1.2)
end

local function fix(mode)
  if busy then return end
  local harper = harperPath()
  if not harper then
    hs.alert.show("Typo fix: harper-cli not found, run the dotfiles rebuild")
    return
  end
  busy = true
  local saved = hs.pasteboard.readAllData() or {}
  local el = focusedElement()

  if mode == "word" then
    -- Cursor inside a word: move to its end so the whole word is checked.
    if isWordChar(charAfterCursor(el)) then
      hs.eventtap.keyStroke({ "alt" }, "right", 0)
    end
  else
    hs.eventtap.keyStroke({ "cmd" }, "right", 0)
  end
  hs.eventtap.keyStroke({ "cmd", "shift" }, "left", 0)

  local function failed(why)
    hs.eventtap.keyStroke({}, "right", 0)
    finish(saved, "Typo fix failed: " .. why)
  end

  -- Every step after this runs in a timer or task callback. Any error there
  -- must still reach finish, which clears busy; otherwise both keys stay dead
  -- until Hammerspoon reloads.
  local function guarded(step)
    return function(...)
      local ok, err = pcall(step, ...)
      if not ok then failed(tostring(err)) end
    end
  end

  local withText = guarded(function(text)
    if not text or text == "" then
      hs.eventtap.keyStroke({}, "right", 0)
      finish(saved, "No text to check")
      return
    end
    local function onDone(_, stdout)
      -- harper-cli exits 1 both when it finds lints and when it fails, so a
      -- run counts as good only when it printed its JSON array.
      local ok, output = pcall(hs.json.decode, stdout or "")
      if not ok or type(output) ~= "table" then
        failed("harper-cli gave no result")
        return
      end
      local fixed, changes = core.fix(text, output, mode)
      if #changes == 0 then
        hs.eventtap.keyStroke({}, "right", 0)
        finish(saved, "No typo")
        return
      end
      -- Transient: clipboard managers skip this short-lived paste.
      hs.pasteboard.writeAllData({
        ["public.utf8-plain-text"] = fixed,
        ["org.nspasteboard.TransientType"] = "",
      })
      hs.eventtap.keyStroke({ "cmd" }, "v", 0)
      local lines = {}
      for _, c in ipairs(changes) do lines[#lines + 1] = c.from .. " → " .. c.to end
      finish(saved, table.concat(lines, "\n"))
    end
    local task = hs.task.new(harper, guarded(onDone),
      { "lint", "--format", "json", "--quiet", "-u", M.dictionary or DICTIONARY })
    if not (task and task:start()) then
      failed("could not start harper-cli")
      return
    end
    task:setInput(text)
    task:closeInput()
  end)

  -- Let the app apply the selection keystrokes before reading it.
  hs.timer.doAfter(0.08, guarded(function()
    local text = selectedTextViaAX(focusedElement())
    if text then withText(text) else selectedTextViaCopy(withText) end
  end))
end

-- An error before fix hands off to its timer would otherwise leave busy set.
function M.press(mode)
  local ok, err = pcall(fix, mode)
  if not ok then
    busy = false
    hs.alert.show("Typo fix failed: " .. tostring(err))
  end
end

local hotkeys = {}

local function updateForApp(bundleID)
  for _, hk in ipairs(hotkeys) do
    if PASS_THROUGH[bundleID] then hk:disable() else hk:enable() end
  end
end

-- opts.harper and opts.dictionary: paths to use instead of the Nix profile's
-- harper-cli and the linked word list.
function M.start(opts)
  M.harper = opts and opts.harper
  M.dictionary = opts and opts.dictionary
  hotkeys = {
    hs.hotkey.new({ "ctrl" }, "f", function() M.press("word") end),
    hs.hotkey.new({ "ctrl", "shift" }, "f", function() M.press("line") end),
  }
  M.watcher = hs.application.watcher.new(function(_, event, app)
    if event == hs.application.watcher.activated and app then
      updateForApp(app:bundleID())
    end
  end)
  M.watcher:start()
  local front = hs.application.frontmostApplication()
  updateForApp(front and front:bundleID())
end

return M
