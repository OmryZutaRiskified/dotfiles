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

local function isWord(cp)
  return cp >= 128 or (cp >= 48 and cp <= 57) or (cp >= 65 and cp <= 90)
    or (cp >= 97 and cp <= 122) or cp == 39
end

-- Every word in text as { s, e }: 0-based start and exclusive end in
-- characters, as Harper counts.
function M.wordSpans(text)
  local spans, i, start = {}, 0, nil
  for _, cp in utf8.codes(text) do
    if isWord(cp) then
      start = start or i
    elseif start then
      spans[#spans + 1] = { s = start, e = i }
      start = nil
    end
    i = i + 1
  end
  if start then spans[#spans + 1] = { s = start, e = i } end
  return spans
end

-- The word the cursor sits on or just after, skipping trailing spaces and
-- punctuation such as "emrchant?".
function M.lastWordSpan(text)
  local spans = M.wordSpans(text)
  local last = spans[#spans]
  if last then return last.s, last.e end
end

-- Taught pairs, one "typo -> word" per line; # starts a comment.
-- Returns a table keyed by the lowercased typo.
function M.parseReplacements(content)
  local map = {}
  for line in (content or ""):gmatch("[^\n]+") do
    local typo, word = line:match("^%s*([^#]-)%s*%->%s*(.-)%s*$")
    if typo and typo ~= "" and word ~= "" then map[typo:lower()] = word end
  end
  return map
end

-- A taught word keeps a capital first letter typed on the typo ("Teh" -> "The").
local function matchCase(typo, word)
  if typo:match("^%u") then return word:sub(1, 1):upper() .. word:sub(2) end
  return word
end

-- harperOutput is harper-cli's decoded `lint --format json` array, and
-- replacements the taught pairs from M.parseReplacements, which win over Harper.
-- mode "word" fixes only the word at the end of text;
-- mode "line" fixes every typo in text.
-- Returns the corrected text and a list of { from = , to = } changes.
function M.fix(text, harperOutput, mode, replacements)
  local taught = {}
  for _, w in ipairs(M.wordSpans(text)) do
    local first, last = byteRange(text, w.s, w.e)
    local typo = text:sub(first, last)
    local word = replacements and replacements[typo:lower()]
    if word then
      taught[#taught + 1] = { s = w.s, e = w.e, to = matchCase(typo, word), taught = true }
    end
  end
  local function overlapsTaught(s, e)
    for _, t in ipairs(taught) do
      if s < t.e and e > t.s then return true end
    end
  end

  local lints = {}
  for _, t in ipairs(taught) do lints[#lints + 1] = t end
  for _, file in ipairs(harperOutput or {}) do
    for _, lint in ipairs(file.lints or {}) do
      local to = replacement(lint)
      if to and not SKIPPED_RULES[lint.rule] and lint.span
        and not overlapsTaught(lint.span.char_start, lint.span.char_end) then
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
        if l.s < we and l.e > ws and (not pick or l.taught
          or (l.spelling and not pick.spelling and not pick.taught)) then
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
