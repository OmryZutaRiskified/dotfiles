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
   `"stayAwake": true` is optional, see above):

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
- Tests: `tests/slack-bridge.test.sh` (stand-ins for the command and Slack).
