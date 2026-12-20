-- Hammerspoon entry point, linked to ~/.hammerspoon by home.nix.
-- Each key feature lives in its own module next to this file.
-- hs.ipc stays unloaded: it would let any program running as this user run
-- code inside Hammerspoon, which holds the Accessibility grant.

-- A load error shows a notification, not Hammerspoon's console window, which
-- takes keyboard focus and would swallow the next keys typed.
local ok, err = pcall(function() require("typo_fix").start() end)
if not ok then
  print("*** ERROR: typo_fix: " .. tostring(err))
  -- Only the first line: a missing module lists every search path after it.
  hs.notify.new({ title = "Typo fix failed to load", informativeText = tostring(err):match("[^\n]*") }):send()
end
