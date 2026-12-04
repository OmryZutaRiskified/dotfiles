// Slack bridge: carries the captain's direct messages to their Infinitary first
// mate and the first mate's replies and cards back, words only. It reaches
// Slack over Socket Mode (an outbound WebSocket, so no open port) and Infinitary
// through the `infinitary-axi` command. Run by the launchd agent in home.nix.
// Node 24+, no packages; runs the .ts directly through Node's type stripping.
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

// ---- pure helpers (exported for tests) ----

/** Hides Slack tokens in anything that reaches a log. */
export function redact(text: string): string {
  return text.replace(/\bxox[a-z]-[A-Za-z0-9-]+|\bxapp-[A-Za-z0-9-]+/g, "[redacted]");
}

const BLOCK_CHARS = 3000;
const MAX_BLOCKS = 50;
// Well under Slack's 50-block and per-message limits; the rest stays on the Mac.
const MAX_CHARS = 12000;
const TRUNCATED_NOTE = "\n\n_The rest of this card is on your Mac._";

/** Splits words into section-block texts of at most 3,000 characters, cutting at line breaks where it can. */
export function blocksOf(words: string): string[] {
  let text = words.trim() || " ";
  let cut = false;
  if (text.length > MAX_CHARS) {
    text = text.slice(0, MAX_CHARS - TRUNCATED_NOTE.length);
    cut = true;
  }
  if (cut) text += TRUNCATED_NOTE;
  const out: string[] = [];
  while (text.length > 0 && out.length < MAX_BLOCKS) {
    if (text.length <= BLOCK_CHARS) {
      out.push(text);
      break;
    }
    let at = text.lastIndexOf("\n", BLOCK_CHARS);
    if (at < BLOCK_CHARS / 2) at = BLOCK_CHARS;
    out.push(text.slice(0, at));
    text = text.slice(at).replace(/^\n/, "");
  }
  return out;
}

export type Choice = { id: string; label: string };

const LINE_CHARS = 160;

/** One sentence per card: the task key, then what it needs, then a decision's choices as numbered short labels. */
export function cardText(card: { title: string; from?: string }, choices: Choice[] = []): string {
  const from = (card.from ?? "").replace(/\*/g, "").trim() || "Card";
  let need = card.title.replace(/\s+/g, " ").trim();
  if (need.length > LINE_CHARS) need = `${need.slice(0, LINE_CHARS - 1).trimEnd()}...`;
  const lines = choices.map((c, i) => `${i + 1}. ${c.label.replace(/\s+/g, " ").trim()}`);
  return [`*${from}*: ${need}`, ...lines].join("\n");
}

/** Maps a captain's reply to a choice by its number, label or button id; undefined when it names none. */
export function choiceOf(reply: string, choices: Choice[]): Choice | undefined {
  const word = reply.trim().replace(/[.!]+$/, "").toLowerCase();
  if (/^\d+$/.test(word)) return choices[Number(word) - 1];
  return choices.find((c) => c.label.trim().toLowerCase() === word || c.id.toLowerCase() === word);
}

type SlackEvent = {
  type?: string;
  channel_type?: string;
  subtype?: string;
  bot_id?: string;
  user?: string;
  team?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  channel?: string;
};

export type Who = { teamId: string; memberId: string };

/** Only the captain's own plain direct messages count. */
export function acceptsEvent(event: SlackEvent, teamId: string | undefined, who: Who): boolean {
  return (
    event.type === "message" &&
    event.channel_type === "im" &&
    !event.subtype &&
    !event.bot_id &&
    event.user === who.memberId &&
    (teamId ?? event.team) === who.teamId &&
    typeof event.text === "string" &&
    event.text.trim() !== ""
  );
}

/** Finds the first object holding `key`, however the command wraps its JSON. */
export function findKey(value: unknown, key: string): unknown {
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (key in record) return record[key];
    for (const inner of Object.values(record)) {
      const found = findKey(inner, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

// ---- state ----

export type CardEntry = { ts: string; hash: string; threadLines: number; closed?: boolean; choices?: Choice[] };
export type State = {
  cards: Record<string, CardEntry>;
  cursor?: string;
  lastHandled?: string;
  channel?: string;
};

export function loadState(file: string): State {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as State;
  } catch {
    return { cards: {} };
  }
}

export function saveState(file: string, state: State): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

// ---- Infinitary command ----

export type Axi = (args: string[]) => Promise<unknown>;

export function axiOf(command: string): Axi {
  return async (args) => {
    try {
      const { stdout } = await run(command, [...args, "--json"], { maxBuffer: 16 * 1024 * 1024 });
      return stdout.trim() ? JSON.parse(stdout) : {};
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; message: string };
      throw new Error(redact(`${args[0]} failed: ${e.stdout || e.stderr || e.message}`.slice(0, 400)));
    }
  };
}

// ---- Slack ----

export type Web = (method: string, body: Record<string, unknown>) => Promise<Record<string, any>>;

export function webOf(token: string, base: string): Web {
  return async (method, body) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${base}/${method}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
      });
      if (res.status === 429 && attempt < 5) {
        await sleep((Number(res.headers.get("retry-after")) || 1) * 1000);
        continue;
      }
      const json = (await res.json()) as Record<string, any>;
      if (!json.ok) throw new Error(`slack ${method}: ${json.error ?? res.status}`);
      return json;
    }
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- the bridge ----

export type Options = {
  who: Who;
  web: Web;
  axi: Axi;
  stateFile: string;
  log: (line: string) => void;
  /** Milliseconds between checks for the first mate's reply after the first minute. */
  replyPollMs?: number;
  /** Longest wait for a reply before telling the captain it is still working. */
  replyGiveUpMs?: number;
};

export class Bridge {
  state: State;
  private seen = new Set<string>();
  private chain: Promise<void> = Promise.resolve();
  private dropped = 0;

  private o: Options;

  constructor(o: Options) {
    this.o = o;
    this.state = loadState(o.stateFile);
  }

  private save() {
    saveState(this.o.stateFile, this.state);
  }

  /** Runs jobs one at a time so words reach the first mate in the order they were sent. */
  private queue(job: () => Promise<void>) {
    this.chain = this.chain.then(job).catch((e) => this.o.log(`error: ${redact(String(e.message ?? e))}`));
    return this.chain;
  }

  /** Called for each Socket Mode events_api payload. */
  handleEvent(event: SlackEvent, teamId?: string) {
    if (!acceptsEvent(event, teamId, this.o.who)) {
      this.dropped++;
      this.o.log(`ignored an event (${this.dropped} so far): type=${event.type} subtype=${event.subtype ?? ""}`);
      return Promise.resolve();
    }
    const id = `${event.channel}:${event.ts}`;
    if (this.seen.has(id)) return Promise.resolve();
    this.seen.add(id);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value as string);
    // Acknowledged at once, not from the queue: an earlier message may still be waiting on the first mate.
    const acked = this.acknowledge(event);
    return this.queue(async () => {
      await acked;
      await this.inbound(event);
    });
  }

  private async acknowledge(event: SlackEvent) {
    try {
      await this.o.web("chat.postMessage", {
        channel: event.channel,
        text: "Got your message.",
        ...(event.thread_ts ? { thread_ts: event.thread_ts } : {}),
      });
    } catch (e) {
      this.o.log(`acknowledgement failed: ${redact(String((e as Error).message))}`);
    }
  }

  private async inbound(event: SlackEvent) {
    const text = event.text as string;
    const channel = event.channel as string;
    this.state.channel = channel;
    const cardId = event.thread_ts
      ? Object.entries(this.state.cards).find(([, c]) => c.ts === event.thread_ts)?.[0]
      : undefined;
    if (cardId) {
      if (this.state.cards[cardId]?.closed) {
        await this.o.web("chat.postMessage", {
          channel,
          thread_ts: event.thread_ts,
          text: "That card is closed. Send your words as a new message instead.",
        });
      } else {
        const entry = this.state.cards[cardId] as CardEntry;
        const choice = choiceOf(text, entry.choices ?? []);
        if (choice) {
          await this.o.axi(["card", "act", cardId, choice.id]);
          await this.post(channel, `Chose: ${choice.label}`, event.thread_ts);
        } else {
          await this.o.axi(["card", "reply", cardId, text]);
          if (entry.choices?.length)
            await this.post(channel, "Sent as a reply. To decide, answer with a number or a label from the list.", event.thread_ts);
        }
      }
    } else {
      await this.say(text, channel);
    }
    this.state.lastHandled = event.ts;
    this.save();
  }

  private async say(text: string, channel: string) {
    const first = (await this.o.axi(["say", text, "--wait", "--for", "50"])) as Record<string, unknown>;
    let reply = typeof first.reply === "string" && !first.reply.startsWith("none yet") ? first.reply : undefined;
    const deadline = Date.now() + (this.o.replyGiveUpMs ?? 30 * 60 * 1000);
    while (reply === undefined && Date.now() < deadline) {
      await sleep(this.o.replyPollMs ?? 5000);
      const answer = await this.o.axi(["api", "inf:conversation:last-turn"]);
      const turn = findKey(answer, "you");
      const last = findKey(answer, "reply") as { text?: string; words?: string } | null | undefined;
      if (typeof turn === "string" && turn.trim() === text.trim() && last) reply = last.words ?? last.text;
    }
    await this.post(channel, reply ?? "Still working on this; no reply yet. Ask again in a bit.");
  }

  private async post(channel: string, words: string, threadTs?: string) {
    const parts = blocksOf(words);
    return this.o.web("chat.postMessage", {
      channel,
      text: words.slice(0, 3000),
      ...(threadTs ? { thread_ts: threadTs } : {}),
      blocks: parts.map((text) => ({ type: "section", text: { type: "mrkdwn", text } })),
    });
  }

  /** Posts each open card once, edits revised or ended ones, and carries the author's thread lines. */
  syncCards() {
    return this.queue(() => this.syncNow());
  }

  private async syncNow() {
    const channel = this.state.channel ?? (await this.openChannel());
    const listed = (await this.o.axi(["card", "list"])) as { cards?: { id: string; title: string; from?: string }[] };
    const rows = listed.cards ?? [];
    const open = new Set(rows.map((c) => c.id));
    for (const row of rows) {
      const id = row.id;
      const shown = (await this.o.axi(["card", "show", id])) as { actions?: Choice[] };
      const choices = (shown.actions ?? []).map((a) => ({ id: a.id, label: a.label }));
      const text = cardText(row, choices);
      const hash = text;
      const known = this.state.cards[id];
      if (!known) {
        const sent = await this.post(channel, text);
        this.state.cards[id] = { ts: sent.ts, hash, threadLines: 0, choices };
        this.save();
      } else if (known.hash !== hash) {
        await this.o.web("chat.update", {
          channel,
          ts: known.ts,
          text: text.slice(0, 3000),
          blocks: blocksOf(text).map((t) => ({ type: "section", text: { type: "mrkdwn", text: t } })),
        });
        known.hash = hash;
        known.choices = choices;
        this.save();
      }
      await this.threadLines(id, channel);
    }
    for (const [id, entry] of Object.entries(this.state.cards)) {
      if (open.has(id) || entry.closed) continue;
      const text = `${entry.hash}\n\n_This card is closed._`;
      await this.o.web("chat.update", {
        channel,
        ts: entry.ts,
        text: text.slice(0, 3000),
        blocks: blocksOf(text).map((t) => ({ type: "section", text: { type: "mrkdwn", text: t } })),
      });
      entry.closed = true;
      this.save();
    }
  }

  private async threadLines(id: string, channel: string) {
    const entry = this.state.cards[id];
    if (!entry) return;
    const thread = (await this.o.axi(["card", "thread", id])) as { replies?: { who: string; text: string }[] };
    const lines = thread.replies ?? [];
    for (const line of lines.slice(entry.threadLines)) {
      if (line.who !== "captain") await this.post(channel, line.text, entry.ts);
      entry.threadLines++;
      this.save();
    }
  }

  private async openChannel(): Promise<string> {
    const res = await this.o.web("conversations.open", { users: this.o.who.memberId });
    this.state.channel = res.channel.id as string;
    this.save();
    return this.state.channel;
  }

  /** Sends what arrived in the direct message while the bridge was down, once. */
  async catchUp() {
    const channel = this.state.channel ?? (await this.openChannel());
    if (!this.state.lastHandled) return;
    const history = await this.o.web("conversations.history", {
      channel,
      oldest: this.state.lastHandled,
      limit: 100,
    });
    const missed = ((history.messages ?? []) as SlackEvent[]).reverse();
    for (const message of missed) {
      await this.handleEvent({ ...message, type: "message", channel_type: "im", channel }, this.o.who.teamId);
    }
  }

  /** Watches the first mate's cards until stopped. */
  async watchCards(stopped: () => boolean) {
    await this.syncCards();
    while (!stopped()) {
      try {
        const out = (await this.o.axi([
          "watch", "--only", "cards", "--for", "50",
          ...(this.state.cursor ? ["--after", this.state.cursor] : []),
        ])) as { cursor?: unknown; reloaded?: boolean; changes?: unknown[] };
        const changed = (out.changes?.length ?? 0) > 0 || out.reloaded;
        if (out.cursor !== undefined) this.state.cursor = String(out.cursor);
        this.save();
        if (changed) await this.syncCards();
      } catch (e) {
        this.o.log(`watch failed: ${redact(String((e as Error).message))}`);
        await sleep(10000);
      }
    }
  }
}

// ---- Socket Mode ----

export type SocketOptions = {
  appToken: string;
  base: string;
  onEvent: (event: SlackEvent, teamId?: string) => void;
  log: (line: string) => void;
  stopped: () => boolean;
};

/** Keeps one Socket Mode connection alive, opening the next before a planned refresh closes the old. */
export async function socketLoop(o: SocketOptions) {
  let current: WebSocket | undefined;
  const open = async () => {
    const res = await fetch(`${o.base}/apps.connections.open`, {
      method: "POST",
      headers: { authorization: `Bearer ${o.appToken}` },
    });
    const json = (await res.json()) as { ok: boolean; url?: string; error?: string };
    if (!json.ok || !json.url) throw new Error(`apps.connections.open: ${json.error ?? res.status}`);
    return new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(json.url as string);
      let ready = false;
      ws.onmessage = (m) => {
        const msg = JSON.parse(String(m.data)) as Record<string, any>;
        if (msg.envelope_id) ws.send(JSON.stringify({ envelope_id: msg.envelope_id }));
        if (msg.type === "hello" && !ready) {
          ready = true;
          resolve(ws);
        } else if (msg.type === "events_api") {
          o.onEvent(msg.payload?.event ?? {}, msg.payload?.team_id);
        } else if (msg.type === "disconnect" && msg.reason === "refresh_requested" && ws === current) {
          open().then((next) => {
            const old = current;
            current = next;
            old?.close();
            o.log("connection refreshed");
          }, (e) => o.log(`refresh failed: ${redact(String(e.message))}`));
        }
      };
      ws.onerror = () => {
        if (!ready) reject(new Error("socket error"));
      };
      ws.onclose = () => {
        if (!ready) reject(new Error("socket closed before hello"));
        if (ws === current) current = undefined;
      };
    });
  };
  for (let backoff = 1000; !o.stopped(); ) {
    if (!current) {
      try {
        current = await open();
        o.log("connected to Slack");
        backoff = 1000;
      } catch (e) {
        o.log(`connect failed: ${redact(String((e as Error).message))}`);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 60000);
        continue;
      }
    }
    await sleep(1000);
  }
  current?.close();
}

// ---- main ----

function keychain(account: string): string {
  return execFileSync(
    "/usr/bin/security",
    ["find-generic-password", "-s", "infinitary-slack-bridge", "-a", account, "-w"],
    { encoding: "utf8" },
  ).trim();
}

export async function main() {
  const home = process.env.SLACK_BRIDGE_HOME ?? join(homedir(), "Library/Application Support/infinitary-slack-bridge");
  const configFile = join(home, "config.json");
  if (!existsSync(configFile)) {
    console.error(`Missing ${configFile}; see home/slack-bridge/README.md`);
    process.exit(78);
  }
  const who = JSON.parse(readFileSync(configFile, "utf8")) as Who;
  const base = process.env.SLACK_API_BASE ?? "https://slack.com/api";
  const botToken = process.env.SLACK_BRIDGE_BOT_TOKEN ?? keychain("bot-token");
  const appToken = process.env.SLACK_BRIDGE_APP_TOKEN ?? keychain("app-token");
  const log = (line: string) => console.log(`${new Date().toISOString()} ${redact(line)}`);
  const bridge = new Bridge({
    who,
    web: webOf(botToken, base),
    axi: axiOf(process.env.INFINITARY_AXI ?? "infinitary-axi"),
    stateFile: join(home, "state.json"),
    log,
  });
  let stop = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stop = true));
  const stopped = () => stop;
  const sockets = socketLoop({ appToken, base, onEvent: (e, t) => void bridge.handleEvent(e, t), log, stopped });
  await bridge.catchUp().catch((e) => log(`catch-up failed: ${redact(String(e.message))}`));
  await Promise.all([sockets, bridge.watchCards(stopped)]);
}

// launchd starts this through the ~/.dotfiles symlink; import.meta.url is the resolved path, so compare resolved paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((e) => {
    console.error(redact(String(e?.stack ?? e)));
    process.exit(1);
  });
}
