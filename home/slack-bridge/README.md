# Slack bridge

Lets you talk to your Infinitary first mate from Slack direct messages, words
only: no pictures, no buttons. It runs on the Mac where Infinitary runs and
connects out to Slack (Socket Mode), so it needs no open port.

## How it talks

- **Every message gets an answer.** Your message goes to the first mate and
  its answer comes back as one line. An answer that takes longer than 45
  seconds gets `Working on it.` first. Messages sent in a burst get one answer
  between them, as in the app, also when you typed the last of them in the app
  itself. A paused first mate's receipt (`Your message is saved.`) comes at
  once and its answer when it is back.
- **One line at a time.** Everything else waits for your reply: the rest of a
  long answer, a new card, a card author's reply. Each line says how many more
  wait. Reply `ok` (or `next`, or a thumbs up) for the next one. Any other
  words go to the first mate, and drop the unsent rest of the answer before
  them.
- **A card is one line**: the task key, then what it needs, with a decision's
  choices numbered below. Reply in the card's Slack thread with a number or a
  label to decide; any other words go to the card as a reply. A card that
  closed while it waited is never sent. A secret's Allow is marked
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
shows `sweep found N missed`, `woke after N s; reconnecting` and
`could not pass on ...` with the reason. Tokens are never logged.

State (the card to message map, and what still waits for an answer or for
your reply): the `state.json` beside the config, mode 0600.

## Notes

- Slack and your workspace's owners keep what crosses it.
- Anyone in your Slack account can instruct your first mate as you.
- Tests: `tests/slack-bridge.test.sh` (stand-ins for the command and Slack).
