local wezterm = require("wezterm")

local config = wezterm.config_builder()

config.color_scheme = "rose-pine-moon"
config.font = wezterm.font("Hack Nerd Font")
config.font_size = 15.0
config.window_background_opacity = 0.8
config.macos_window_background_blur = 50
config.hide_tab_bar_if_only_one_tab = true
config.window_decorations = "RESIZE"

-- Dim unfocused windows so the focused one is obvious at a glance.
local UNFOCUSED_FOREGROUND_TEXT_HSB = { hue = 1.0, saturation = 0.25, brightness = 0.45 }
local UNFOCUSED_WINDOW_BACKGROUND_OPACITY = 0.62

-- get_config_overrides() hands back a copy, so the current value is never the
-- same table we last stored; compare the fields instead of the identity.
local function same_text_hsb(actual, expected)
	if actual == nil or expected == nil then
		return actual == expected
	end
	return actual.hue == expected.hue
		and actual.saturation == expected.saturation
		and actual.brightness == expected.brightness
end

wezterm.on("window-focus-changed", function(window)
	local overrides = window:get_config_overrides() or {}
	local text_hsb, opacity
	if not window:is_focused() then
		text_hsb = UNFOCUSED_FOREGROUND_TEXT_HSB
		opacity = UNFOCUSED_WINDOW_BACKGROUND_OPACITY
	end

	-- Only write when one of the two values we own actually changes; a redundant
	-- set_config_overrides() call would trigger another config reload.
	if same_text_hsb(overrides.foreground_text_hsb, text_hsb) and overrides.window_background_opacity == opacity then
		return
	end

	overrides.foreground_text_hsb = text_hsb
	overrides.window_background_opacity = opacity
	window:set_config_overrides(overrides)
end)

-- Cmd+V pastes text as usual. When the clipboard holds an image and no text,
-- forward Ctrl+V instead, which is the key terminal apps such as Claude Code
-- listen for to read an image from the clipboard.
local function clipboard_is_image_only()
	local ok, info = wezterm.run_child_process({ "/usr/bin/osascript", "-e", "clipboard info" })
	if not ok or info == nil then
		return false
	end
	local has_image = info:find("PNGf") or info:find("TIFF") or info:find("JPEG")
	local has_text = info:find("utf8") or info:find("string") or info:find("Unicode text")
	return has_image ~= nil and has_text == nil
end

config.keys = {
	{
		key = "v",
		mods = "CMD",
		action = wezterm.action_callback(function(window, pane)
			if clipboard_is_image_only() then
				window:perform_action(wezterm.action.SendKey({ key = "v", mods = "CTRL" }), pane)
			else
				window:perform_action(wezterm.action.PasteFrom("Clipboard"), pane)
			end
		end),
	},
}

-- Cmd+click opens the link under the cursor, even inside herdr, which captures
-- the mouse for its own panes (mouse_reporting = true matches that case).
config.mouse_bindings = {
	{
		event = { Up = { streak = 1, button = "Left" } },
		mods = "CMD",
		mouse_reporting = true,
		action = wezterm.action.OpenLinkAtMouseCursor,
	},
	{
		event = { Up = { streak = 1, button = "Left" } },
		mods = "CMD",
		mouse_reporting = false,
		action = wezterm.action.OpenLinkAtMouseCursor,
	},
	-- Swallow the matching Cmd+press so herdr does not also start a selection.
	{
		event = { Down = { streak = 1, button = "Left" } },
		mods = "CMD",
		mouse_reporting = true,
		action = wezterm.action.Nop,
	},
}

return config
