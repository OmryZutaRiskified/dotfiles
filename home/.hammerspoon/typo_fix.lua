-- Typo-fix keys, in any app:
--   Ctrl+F        fixes the word at or just before the cursor
--   Ctrl+Shift+F  fixes every typo on the current line
--   Ctrl+Option+F teaches the word at the cursor as the fix for a typo
-- Text is checked offline by harper-cli (Nix or Homebrew) with the optional
-- word list in ~/.config/harper/dictionary.txt; taught pairs in
-- ~/.config/harper/replacements.txt win over Harper. The fix is pasted in
-- place, so Cmd+Z undoes it.

local core = require("typo_fix_core")

local M = {}
local log = hs.logger.new("typo_fix", "info")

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
local REPLACEMENTS = HOME .. "/.config/harper/replacements.txt"

-- Read on every press, so a pair taught or edited by hand counts at once.
local function replacements()
  local f = io.open(M.replacementsPath or REPLACEMENTS, "r")
  if not f then return {} end
  local content = f:read("a")
  f:close()
  return core.parseReplacements(content)
end

-- Hammerspoon starts with launchd's PATH, which has neither the Nix profile
-- nor Homebrew in it.
local function harperPath()
  if M.harper then return M.harper end
  local candidates = {
    "/etc/profiles/per-user/" .. (os.getenv("USER") or "") .. "/bin/harper-cli",
    HOME .. "/.nix-profile/bin/harper-cli",
    "/run/current-system/sw/bin/harper-cli",
    "/opt/homebrew/bin/harper-cli",
    "/usr/local/bin/harper-cli",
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

-- Checks text with harper-cli and calls done(err, fixed, changes) once.
-- taught: pairs to apply first; the saved ones when nil.
-- harper-cli exits 1 both when it finds lints and when it fails, so a run
-- counts as good only when it printed its JSON array.
local function runHarper(text, mode, done, taught)
  local harper = harperPath()
  if not harper then
    done("harper-cli not found; the dotfiles rebuild installs it (README, Typo-fix keys)")
    return
  end
  -- The word list is optional (README, teammate install). Without it
  -- harper-cli uses its own default user dictionary.
  local args = { "lint", "--format", "json", "--quiet" }
  local dictionary = M.dictionary or DICTIONARY
  if hs.fs.attributes(dictionary) then
    table.insert(args, "-u")
    table.insert(args, dictionary)
  end
  local task = hs.task.new(harper, function(_, stdout)
    local ok, output = pcall(hs.json.decode, stdout or "")
    if not ok or type(output) ~= "table" then
      done("harper-cli gave no result")
      return
    end
    local okFix, fixed, changes = pcall(core.fix, text, output, mode, taught or replacements())
    if not okFix then done(tostring(fixed)) return end
    done(nil, fixed, changes)
  end, args)
  if not task then
    done("could not start harper-cli")
    return
  end
  -- Input written after start() can arrive after harper-cli has already read
  -- an empty stdin and found nothing, so it is primed before the start.
  task:setInput(text)
  if not task:start() then
    done("could not start harper-cli")
    return
  end
  task:closeInput()
end

local SELF_CHECK_TEXT = "segment for test emrchant?"
local SELF_CHECK_FIXED = "segment for test merchant?"

-- Runs on load: a known typo through the keys' own harper check, without
-- taught pairs (one could rewrite "emrchant"), so a missing or broken
-- harper-cli is reported at login rather than on the first press. It is a
-- notification, not an on-screen alert, since the person may be mid-work.
-- The result stays in M.selfCheckResult: "ok" or the problem.
function M.selfCheck()
  M.selfCheckResult = nil
  runHarper(SELF_CHECK_TEXT, "word", function(err, fixed)
    local problem = err
    if not problem and fixed ~= SELF_CHECK_FIXED then
      problem = "harper-cli left the test line as \"" .. tostring(fixed) .. "\""
    end
    M.selfCheckResult = problem or "ok"
    if problem then
      log.e("self-check: " .. problem)
      hs.notify.new({ title = "Typo fix is not working", informativeText = problem }):send()
    end
  end, {})
end

-- Saves "typo -> word" so the next press fixes typo as word. Returns an error
-- message, or nil once saved.
function M.teach(typo, word)
  typo = (typo or ""):match("^%s*(.-)%s*$")
  word = (word or ""):match("^%s*(.-)%s*$")
  if typo == "" or word == "" or typo:find("->", 1, true) or typo:find("#", 1, true) then
    return "a taught pair needs a typo and a word"
  end
  local path = M.replacementsPath or REPLACEMENTS
  local f, err = io.open(path, "a")
  if not f then return "cannot save to " .. path .. ": " .. tostring(err) end
  f:write(typo, " -> ", word, "\n")
  f:close()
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

local function notifyError(message)
  log.e(message)
  hs.alert.show("Typo fix failed: " .. message, 3)
end

local function fix(mode)
  if busy then return end
  -- Without Accessibility the keystrokes below go nowhere; ask once instead.
  if not hs.accessibilityState(true) then
    hs.alert.show("Typo fix: allow Hammerspoon in System Settings > Privacy & Security > Accessibility", 4)
    return
  end
  if not harperPath() then
    notifyError("harper-cli not found; the dotfiles rebuild installs it (README, Typo-fix keys)")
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
    log.e(why)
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
    runHarper(text, mode, guarded(function(err, fixed, changes)
      if err then
        failed(err)
        return
      end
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
      if mode == "word" then
        M.lastFix = { from = changes[1].from, to = changes[1].to, at = hs.timer.secondsSinceEpoch() }
      end
      local lines = {}
      for _, c in ipairs(changes) do lines[#lines + 1] = c.from .. " → " .. c.to end
      finish(saved, table.concat(lines, "\n"))
    end))
  end)

  -- Let the app apply the selection keystrokes before reading it.
  hs.timer.doAfter(0.08, guarded(function()
    local text = selectedTextViaAX(focusedElement())
    if text then withText(text) else selectedTextViaCopy(withText) end
  end))
end

-- Ctrl+Option+F: the word just before the cursor is the right word. A prompt
-- asks for its typo, filled in with the one the last Ctrl+F replaced if that
-- was in the last two minutes, so Enter confirms it. It always asks, because
-- a wrong pair would be applied ahead of Harper everywhere.
local function teachAtCursor()
  if busy then return end
  if not hs.accessibilityState(true) then
    hs.alert.show("Typo fix: allow Hammerspoon in System Settings > Privacy & Security > Accessibility", 4)
    return
  end
  busy = true
  local saved = hs.pasteboard.readAllData() or {}
  hs.eventtap.keyStroke({ "alt", "shift" }, "left", 0)
  hs.timer.doAfter(0.08, function()
    local function withWord(text)
      local ok, err = pcall(function()
        hs.eventtap.keyStroke({}, "right", 0)
        local word = text and text:match("([%w'\128-\255]+)%W*$")
        if not word then
          finish(saved, "Teach: put the cursor right after the right word")
          return
        end
        local last = M.lastFix
        local suggested = ""
        if last and hs.timer.secondsSinceEpoch() - last.at < 120 and last.to ~= word then
          suggested = last.from
        end
        local button, typo = hs.dialog.textPrompt("Teach a typo",
          "Which typo should become “" .. word .. "”?", suggested, "Save", "Cancel")
        if button ~= "Save" then
          finish(saved, "Nothing taught")
          return
        end
        local failure = M.teach(typo, word)
        M.lastFix = nil
        finish(saved, failure and ("Teach failed: " .. failure) or ("Taught " .. typo .. " → " .. word))
      end)
      if not ok then
        log.e(tostring(err))
        finish(saved, "Teach failed: " .. tostring(err))
      end
    end
    local text = selectedTextViaAX(focusedElement())
    if text then withWord(text) else selectedTextViaCopy(withWord) end
  end)
end

-- An error before fix hands off to its timer would otherwise leave busy set.
function M.press(mode)
  local ok, err = pcall(mode == "teach" and teachAtCursor or fix, mode)
  if not ok then
    busy = false
    notifyError(tostring(err))
  end
end

local hotkeys = {}

local function updateForApp(bundleID)
  for _, hk in ipairs(hotkeys) do
    if PASS_THROUGH[bundleID] then hk:disable() else hk:enable() end
  end
end

-- opts.harper, opts.dictionary and opts.replacements: paths to use instead of
-- the found harper-cli and the files in ~/.config/harper.
function M.start(opts)
  M.harper = opts and opts.harper
  M.dictionary = opts and opts.dictionary
  M.replacementsPath = opts and opts.replacements
  hotkeys = {
    hs.hotkey.new({ "ctrl" }, "f", function() M.press("word") end),
    hs.hotkey.new({ "ctrl", "shift" }, "f", function() M.press("line") end),
    hs.hotkey.new({ "ctrl", "alt" }, "f", function() M.press("teach") end),
  }
  M.watcher = hs.application.watcher.new(function(_, event, app)
    if event == hs.application.watcher.activated and app then
      updateForApp(app:bundleID())
    end
  end)
  M.watcher:start()
  local front = hs.application.frontmostApplication()
  updateForApp(front and front:bundleID())
  M.selfCheck()
end

return M
