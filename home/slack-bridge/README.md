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
- **Every message says what it is about** on its first line and ends with one
  line saying what to reply. None carries HTML: a link comes as a Slack link.
  - an answer names the words it answers, then gives the first mate's whole
    answer;
  - a card gives its task key and what it needs, a short plain reason (at most
    400 characters), its first web link, and a decision's choices numbered
    below, the recommended one marked. Folded parts, preformatted blocks,
    drawings and the request an approval card holds stay on the Mac. A card with
    more to read and no web link says `The rest is on your Mac.`;
  - a card author's reply in its thread names the card and who wrote it.
- **A queue of ready messages, one at a time.** Cards, a card author's
  replies and answers are rendered into messages as they appear and wait in a
  queue kept on disk. Reply `k` (or `next`, `ok`, or a thumbs up) and
  the top one is posted straight from memory: no command call, no first mate,
  logged as `served next in N ms`. With nothing queued it says `Nothing
  waiting.` A go-ahead in a card's thread does the same and is never sent to
  the card. Order: answers to you, then decisions (cards with choices), then
  updates; the oldest first within each. Each message's last line says how
  many more wait. New typed words drop an answer you have not read yet, but
  never one to spoken words. A message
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

- **Quick first words, in about 5 seconds.** Words the bridge does not handle
  itself first go to Claude Sonnet, which sees the queue, the cards sent and
  still open, the crew's task list and the last few spoken turns. It has no
  tools and only picks one of three:
  - it answers, when those facts hold the answer, in one or two short sentences;
  - it reads the next waiting message aloud, as `next` does, also when
    "decision" was heard as "season" or "precision";
  - it says what it heard and passes your words to the first mate. The phone
    reads only the first reply in a thread, so the real answer waits first in
    the queue: say `next`. Unread ones are all kept.

  Sonnet never decides, approves, merges or sends. An order goes to the first
  mate whatever Sonnet makes of it. After 6 seconds, an error or any other
  reply, your words go to the first mate with no quick line.
- **A yes says where it went.** With no read-back waiting for it, a bare
  `yes` goes to the first mate, which may have just asked you something, and the
  bridge says so and that nothing is sent or pressed yet.
- **It uses the Mac's own Claude sign-in** (`~/.local/bin/claude`, no key) and
  its allowance. When that sign-in ends, only the quick line is lost.

- **Only your own bot's root messages count**, in your direct message. A bot
  message without the mark, from another bot, in another channel or inside a
  thread is ignored, and the bridge strips a leading mark from its own posts.
- **Short answers.** Voice words go to the first mate behind a note asking
  for one or two short sentences, the topic first, and never for a click or a
  look at a screen. An answer past about 300
  characters is cut at a sentence, ends with "The rest is in Slack.", and
  waits whole in the queue (reply `k`). `🎙 next` posts it without reading it
  again, and reads the message after it.
- **`🎙 next`** reads the top waiting line into the thread (a card's need and one
  sentence; the whole line is also posted in the direct message), with "Say one for ..., two for ...".
  `🎙 bye` ends with no call to the first mate.
- **Deciding by number.** After a decision was read out, a number or label
  gets "Choose one, Approve and build, on <card>? Say yes." and nothing is
  pressed. Only `🎙 yes` within 2 minutes presses it, once; anything else
  cancels. A decision voice cannot
  finish (a secret, or an integration or write asking to go ahead) is said once
  to wait, stays in the queue, and `next` goes on to one you can finish.
- **Picks** in `config.json` (each on by default):
  `"voice": { "short": true, "decide": true, "quick": true }`. With
  `"decide": false` a number answers "It waits for later. Say next for another one." With
  `"quick": false` spoken words go straight to the first mate. Restart the
  agent after a change.
- Log lines: `voice heard`, `voice answered after N s`, `voice served next in N ms`,
  `voice quick say in N ms` (or `next`, `pass`), `voice quick gave no line in N ms`.

### The shortcut "First Mate" (build it once in the Shortcuts app)

The shortcut holds no key in this repo: the dotfiles are public. Build it in
the Shortcuts app on the Mac (it syncs to the iPhone through iCloud). Every
action from step 3 on sits inside the outer **Repeat**.

1. New shortcut, named `First Mate` (this is what Siri listens for).
2. A **Text** with the bot token (`xoxb-...`, Slack app settings, OAuth and
   Permissions), then **Set variable** `Key`. A **Text** with your direct
   message's channel id (`D...`; on the Mac:
   `python3 -c "import json,os;print(json.load(open(os.path.expanduser('~/Library/Application Support/infinitary-slack-bridge/state.json')))['channel'])"`),
   then **Set variable** `Channel`.
3. **Repeat 20 times**. **Ask for Input** (Text), prompt `Go ahead`; this makes
   Siri speak and listen.
4. **Get contents of URL** `https://slack.com/api/chat.postMessage`, method
   POST, header `Authorization` = `Bearer ` + `Key`, form fields `channel` =
   `Channel`, `text` = `🎙 ` followed by the input. **Get dictionary value**
   `ts`, **Set variable** `Thread`.
5. **If** `Thread` does not have any value: **Speak** `Slack did not take that`,
   **Stop this shortcut**. Otherwise: **Speak** `Asked`.
6. **Nothing**, **Set variable** `Answer` to it, so each round starts empty.
7. **Repeat 40 times** (every 2 seconds, up to 80 seconds), and inside it
   **If** `Answer` does not have any value:
   - **If** any of: Repeat Index (the inner one, shown as Repeat Index 2) is
     15, is 30: **Speak** `Still working`.
   - **Wait** 2 seconds.
   - **Get contents of URL** `https://slack.com/api/conversations.replies`,
     POST, same header, form fields `channel` = `Channel`, `ts` = `Thread`.
     **Get dictionary value** `messages`, **Set variable** `Messages`,
     **Count** it.
   - **If** the count is greater than 1: **Get item** at index 2 of
     `Messages`, **Get dictionary value** `text`, **Set variable** `Answer`.

   There is no "stop repeat" action: once `Answer` is set, the remaining
   rounds do nothing.
8. After that repeat: **If** `Answer` has any value: **Speak** `Answer`; a
   **Text** holding `Answer`; **If** that Text is `Goodbye.`: **Stop this
   shortcut**. Otherwise: **Speak** `The answer will be in Slack`, **Stop this
   shortcut**. (`Answer` alone offers only "has any value"; the Text gives
   the If a text to compare.)
9. Run it once by tapping and choose Always Allow for slack.com. Then try
   "Hey Siri, First Mate", parked. If the log shows `ignored an event` and no
   `voice heard`, the running bridge predates the voice line: restart it (see
   Updating).

To end, say "bye": the bridge answers "Goodbye." to bye or goodbye in any case
or punctuation, and the shortcut stops on that answer. For `next` and a
decision, just say them ("next", "one", "yes"): the shortcut posts them like
any other words, and the bridge reads them as commands. No shortcut file is
kept here: `shortcuts sign` refused hand-written files, and the key and
channel would have to be filled in anyway.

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
