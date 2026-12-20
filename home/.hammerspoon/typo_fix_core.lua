-- Pure text logic for the typo-fix keys: turns harper-cli's JSON lints into
-- a corrected string. No Hammerspoon calls, so tests can run it in plain Lua.

local M = {}

-- Chat messages are often all lowercase on purpose; capitalizing the first
-- word of a Slack line is a change nobody asked for.
local SKIPPED_RULES = { SentenceCapitalization = true }

-- Harper offers "Replace with: “x”", "Remove ..." and "Insert ..." strings.
-- Only a replacement says exactly what text to write back.
local function replacement(lint)
  local first = lint.suggestions and lint.suggestions[1]
  if type(first) ~= "string" then return nil end
  return first:match("^Replace with: “(.*)”$")
end

-- Harper spans count Unicode characters from 0; Lua strings index bytes from 1.
local function byteRange(text, charStart, charEnd)
  local first = utf8.offset(text, charStart + 1)
  local after = utf8.offset(text, charEnd + 1)
  if not first or not after then return nil end
  return first, after - 1
end

-- The character span of the last word in text: the word the cursor sits on or
-- just after, skipping trailing spaces and punctuation such as "emrchant?".
function M.lastWordSpan(text)
  local chars = {}
  for _, cp in utf8.codes(text) do chars[#chars + 1] = cp end
  local function isWord(cp)
    return cp >= 128 or (cp >= 48 and cp <= 57) or (cp >= 65 and cp <= 90)
      or (cp >= 97 and cp <= 122) or cp == 39
  end
  local e = #chars
  while e > 0 and not isWord(chars[e]) do e = e - 1 end
  if e == 0 then return nil end
  local s = e
  while s > 1 and isWord(chars[s - 1]) do s = s - 1 end
  return s - 1, e -- 0-based start, exclusive end, as Harper counts
end

-- harperOutput is harper-cli's decoded `lint --format json` array.
-- mode "word" fixes only the lint touching the last word of text;
-- mode "line" fixes every lint in text.
-- Returns the corrected text and a list of { from = , to = } changes.
function M.fix(text, harperOutput, mode)
  local lints = {}
  for _, file in ipairs(harperOutput or {}) do
    for _, lint in ipairs(file.lints or {}) do
      local to = replacement(lint)
      if to and not SKIPPED_RULES[lint.rule] and lint.span then
        lints[#lints + 1] = {
          s = lint.span.char_start, e = lint.span.char_end,
          to = to, spelling = lint.kind == "Spelling",
        }
      end
    end
  end

  if mode == "word" then
    local ws, we = M.lastWordSpan(text)
    local pick
    if ws then
      for _, l in ipairs(lints) do
        if l.s < we and l.e > ws and (not pick or (l.spelling and not pick.spelling)) then
          pick = l
        end
      end
    end
    lints = { pick }
  end

  -- Apply from the end so earlier spans keep their positions.
  table.sort(lints, function(a, b) return a.s > b.s end)
  local changes, lastStart = {}, math.huge
  for _, l in ipairs(lints) do
    if l.e <= lastStart then
      local first, last = byteRange(text, l.s, l.e)
      if first then
        local from = text:sub(first, last)
        if from ~= l.to then
          text = text:sub(1, first - 1) .. l.to .. text:sub(last + 1)
          table.insert(changes, 1, { from = from, to = l.to })
        end
        lastStart = l.s
      end
    end
  end
  return text, changes
end

return M
