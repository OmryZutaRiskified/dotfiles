# Slack bridge

Lets you talk to your Infinitary first mate from Slack direct messages, words
only: no pictures, no buttons. It runs on the Mac where Infinitary runs and
connects out to Slack (Socket Mode), so it needs no open port.

## How it talks

- **Every message gets an answer, and `next` never waits for one.** Words
  for the first mate get an instant `Sent.` line, and go to the first mate in
  the background. When its answer lands, that line turns into `Answer ready,
  reply k (N waiting).` and the answer joins the queue. An answer that takes
  longer than 45 seconds first turns the line into `Working on it.`. Messages
  sent in a burst get one answer between them, as in the app, also when you
  typed the last of them in the app itself. A paused first mate's receipt
  (`Your message is saved.`) shows at once and its answer comes when it is back.
- **Every message is whole.** It says what it is about on its first line,
  then carries all of it, then ends with one line saying what to reply:
  - an answer names the words it answers, then gives the first mate's whole
    answer;
  - a card gives its task key and what it needs, the card's own words, and a
    decision's choices numbered below, the recommended one marked;
  - a card author's reply in its thread names the card and who wrote it.
- **A queue of ready messages, one at a time.** Cards, a card author's
  replies and answers are rendered into messages as they appear and wait in a
  queue kept on disk. Reply `k` (or `next`, `ok`, or a thumbs up) and
  the top one is posted straight from memory: no command call, no first mate,
  logged as `served next in N ms`. With nothing queued it says `Nothing
  waiting.` A go-ahead in a card's thread does the same and is never sent to
  the card. Order: answers to you, then decisions (cards with choices), then
  updates; the oldest first within each. Each message's last line says how
  many more wait. New words drop an answer you have not read yet. A message
  whose card closed is removed before you see it.
- **Answering a card**: the first mate's own cards show what they need
  alone, with no task key. Reply in the card's Slack thread with a number or
  a label to decide (pressed at once, without waiting on anything else); any
  other words go to the card as a reply. A secret's Allow is marked
  `(confirm on your Mac)`: Infinitary then asks for Touch ID or your password
  there, and the bridge does not get around that.
- **Nothing you send is lost.** After every reconnect, on waking from sleep
  and every ten minutes, the bridge reads the direct message and its card
  threads back and answers what the connection did not deliver. While
  Infinitary cannot be reached, the bridge says so once, keeps your messages
  for up to a day and passes them on in order.
- **A sleeping Mac hears nothing until it next wakes.** The bridge holds the
  Mac awake only while it owes you an answer (at most half an hour a message).
  To be heard at once while you are away, add `"stayAwake": true` to
  `config.json` and restart the agent: the Mac then stays awake while plugged
  in (the display still sleeps and locks; a closed lid or battery power still
  sleeps). No password is needed either way.

## Voice line (Siri)

"Hey Siri, first mate" (also in CarPlay) runs a shortcut on your iPhone that posts
your spoken words to your direct message with the bot's own key, behind the
mark `🎙 `. The bridge treats such a message as your words, passes it to the
first mate and posts the answer at once as a reply in that message's thread,
as plain speakable text (no markdown, links, code, emoji or mentions). Nothing
new listens on the Mac; it needs no new Slack permission.

- **Only your own bot's root messages count**, in your direct message. A bot
  message without the mark, from another bot, in another channel or inside a
  thread is ignored, and the bridge strips a leading mark from its own posts.
- **Short answers.** Voice words go to the first mate behind "(Spoken from the
  car: answer in two or three plain sentences.)". An answer past about 1,200
  characters is cut at a sentence, ends with "The rest is in Slack.", and
  waits whole in the queue (reply `k`).
- **`🎙 next`** reads the top waiting line into the thread (the whole line is
  also posted in the direct message), with "Say one for ..., two for ...".
  `🎙 bye` ends with no call to the first mate.
- **Deciding by number.** After a decision was read out, a number or label
  gets "Choose one, Approve and build, on <card>? Say yes." and nothing is
  pressed. Only `🎙 yes` within 2 minutes presses it, once; anything else
  cancels. A choice marked "confirm on your Mac" always stays on the Mac.
- **Picks** in `config.json` (both default to true / short):
  `"voice": { "short": true, "decide": true }`. With `"decide": false` a
  number answers "Decide that one on a screen."
- Log lines: `voice heard`, `voice answered after N s`, `voice served next in N ms`.

### The shortcut "First mate" (build it once on the iPhone)

The shortcut holds no key in this repo: the dotfiles are public. Build it in
the Shortcuts app (about 5 minutes):

1. New shortcut, named `First mate` (this is what Siri listens for).
2. Add two **Text** actions: the bot token (`xoxb-...`, Slack app settings,
   OAuth and Permissions) and your direct message's channel id (`D...`; on the
   Mac: `python3 -c "import json,os;print(json.load(open(os.path.expanduser('~/Library/Application Support/infinitary-slack-bridge/state.json')))['channel'])"`).
   Name them `Key` and `Channel`, and fill them once. Add **Set variable**
   `Done` to `no`.
3. **Repeat 20 times**, then inside it:
4. **Ask for Input** (Text), prompt `Go ahead` on the first round and `Anything else?` on later
   ones (the repeat index); this makes Siri speak and listen.
5. **Change case** of the input to lower case, **Replace text** `.` and `!` with nothing; **If** the
   result is `bye` or `goodbye`: **Stop this shortcut**.
6. **Get contents of URL** `https://slack.com/api/chat.postMessage`, method
   POST, header `Authorization: Bearer <Key>`, form fields `channel` = `Channel`,
   `text` = `🎙 ` followed by the input. **Get dictionary value** `ts` as `Thread`.
7. **Speak text** `Asked`. **Set variable** `Done` to `no`.
8. **Repeat 45 times** (every 2 seconds, up to 90 seconds): **If** `Done` is `no`, then
   **Wait** 2 seconds; **Get contents of URL** `https://slack.com/api/conversations.replies`,
   POST, same header, form fields `channel`, `ts` = `Thread`; **Get dictionary value**
   `messages`; **Count** it; **If** the count is greater than 1: **Get item** at index 2,
   **Get dictionary value** `text`, **Speak text** it, **Set variable** `Done` to `yes`.
   Otherwise **Calculate** the repeat index modulo 7; **If** it is 0 (about every 15 seconds),
   **Speak text** `Still working`. There is no "stop repeat" action: `Done` makes the
   remaining rounds do nothing.
9. After that repeat: **If** `Done` is `no`, **Speak text** `The answer will be in Slack`.
10. Add to Siri: say "First mate". Try it once, parked.

For `next` and a decision, just say them ("next", "one", "yes"): the shortcut
posts them like any other words, and the bridge reads them as commands.
No shortcut file is kept here: a hand-written one cannot be checked without
an iPhone, and signing one (`shortcuts sign --mode anyone`) is left until it
can be tried on a built shortcut. The key and channel fields would be blank.

## One-time setup

1. In your Slack app: turn on Socket Mode and create an app-level token
   (`connections:write`); enable the Messages tab; subscribe the bot to the
   `message.im` event; give the bot `chat:write`, `im:history`, `im:read`,
   `im:write`; install it to the workspace.
2. In Infinitary: Settings, Integrations, switch the command on.
3. Put both tokens in the login Keychain (the prompt hides what you type):

   ```bash
   security add-generic-password -U -s infinitary-slack-bridge -a bot-token -w
   security add-generic-password -U -s infinitary-slack-bridge -a app-token -w
   ```

4. Write `~/Library/Application Support/infinitary-slack-bridge/config.json`
   with your workspace and member IDs (only this member's DMs are heard;
   `"stayAwake": true` and the voice picks are optional, see above):

   ```json
   { "teamId": "T0123456", "memberId": "U0123456" }
   ```

5. Apply the config (`./rebuild.sh`); the launchd agent `slack-bridge` starts.

## Updating

launchd runs `bridge.ts` straight from this checkout, so a change to the
bridge alone needs no rebuild and no password: pull, then restart the agent.

```bash
launchctl kickstart -k "gui/$(id -u)/org.nix-community.home.slack-bridge"
```

## Logs and state

`~/Library/Logs/slack-bridge.log` follows each message by its Slack time:
`heard`, `passed ... to the first mate`, `answered ... after N s`. It also
shows `served next in N ms`, `sweep found N missed`, `woke after N s; reconnecting` and
`could not pass on ...` with the reason. Tokens are never logged.

State (the card to message map, the queue of ready lines, and what still waits
for an answer): the `state.json` beside the config, mode 0600.

## Notes

- Slack and your workspace's owners keep what crosses it.
- Anyone in your Slack account can instruct your first mate as you.
- The phone shortcut holds the bot's key: whoever runs it on your unlocked phone
  can instruct your first mate as you, and the key can also read the direct message.
- Tests: `tests/slack-bridge.test.sh` (stand-ins for the command and Slack).
