# Slack bridge

Lets you talk to your Infinitary first mate from Slack direct messages, words
only: no pictures, no buttons. Your message goes to the first mate; its reply,
and each card it shows, comes back as one line: the task key, then what it needs, with a decision's choices numbered below. Reply in the card's Slack thread with a number or a label to decide; any other words go to the card as a reply. It runs on the Mac where Infinitary runs and
connects out to Slack (Socket Mode), so it needs no open port.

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
   with your workspace and member IDs (only this member's DMs are heard):

   ```json
   { "teamId": "T0123456", "memberId": "U0123456" }
   ```

5. Apply the config (`./rebuild.sh`); the launchd agent `slack-bridge` starts.

Logs: `~/Library/Logs/slack-bridge.log`. State (card to message map): the
`state.json` beside the config, mode 0600. Tokens are never logged.

## Notes

- Slack and your workspace's owners keep what crosses it.
- Anyone in your Slack account can instruct your first mate as you.
- Tests: `tests/slack-bridge.test.sh` (stand-ins for the command and Slack).
