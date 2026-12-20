-- Hammerspoon entry point, linked to ~/.hammerspoon by home.nix.
-- Each key feature lives in its own module next to this file.

-- Lets the `hs` command (installed with the app) talk to Hammerspoon, which
-- tests/typo-fix-hammerspoon.test.sh uses. Code sent with `hs -c` must only
-- return values: a function it leaves behind keeps that session's print, and
-- calling it after the session ends fails inside hs/ipc.lua.
require("hs.ipc")

require("typo_fix").start()
