// Slack bridge: carries the captain's direct messages to their Infinitary first
// mate and the first mate's replies and cards back, words only. It reaches
// Slack over Socket Mode (an outbound WebSocket, so no open port) and Infinitary
// through the `infinitary-axi` command. Run by the launchd agent in home.nix.
// Node 24+, no packages; runs the .ts directly through Node's type stripping.
//
// Three rules shape it. Every message the captain sends is answered: what the
// socket missed (a sleeping Mac, a dropped connection) is read back from the
// direct message's history after each reconnect and every ten minutes. The
// captain gets one message at a time, each whole: what it is about, all of it,
// and what to reply. Anything else waits in a queue of messages already
// rendered, and "next" posts the top one straight from memory, with no command
// call and no first mate in between. And a word the first mate must answer gets
// an instant "Sent": the answer joins the queue when it lands.
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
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
const TRUNCATED_NOTE = "\n\n_The rest is on your Mac._";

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

export type Choice = { id: string; label: string; recommended?: boolean };

const LINE_CHARS = 160;

/** The app confirms an allowed secret on the computer itself; pressed from Slack, that step is easy to miss. */
const confirmedOnMac = (choice: Choice) => /^allow-/.test(choice.id);

/** How the app's command names the sender of the first mate's own cards. */
const FIRST_MATE = "your first mate";

/**
 * A card as one message: the task key and what it needs on the first line, then the card's own words, then a
 * decision's choices as numbered short labels. The first mate's own cards name no sender: the captain asked for
 * only the words.
 */
export function cardText(card: { title: string; from?: string }, choices: Choice[] = [], body = ""): string {
  const from = (card.from ?? "").replace(/\*/g, "").trim() || "Card";
  let need = card.title.replace(/\s+/g, " ").trim();
  if (need.length > LINE_CHARS) need = `${need.slice(0, LINE_CHARS - 1).trimEnd()}...`;
  const head = from.toLowerCase() === FIRST_MATE ? need : `*${from}*: ${need}`;
  const lines = choices.map(
    (c, i) =>
      `${i + 1}. ${c.label.replace(/\s+/g, " ").trim()}${c.recommended ? " (recommended)" : ""}${confirmedOnMac(c) ? " (confirm on your Mac)" : ""}`,
  );
  const words = body.trim();
  return [words ? `${head}\n${words}` : head, ...(lines.length > 0 ? [lines.join("\n")] : [])].join("\n\n");
}

const ASKED_CHARS = 80;

/** A whole answer of the first mate's, under a line naming the captain's words it answers. */
export function answerText(asked: string | undefined, words: string): string {
  let about = (asked ?? "").replace(/\s+/g, " ").trim();
  if (about.length > ASKED_CHARS) about = `${about.slice(0, ASKED_CHARS - 3).trimEnd()}...`;
  const head = about ? `_Your first mate's answer to "${about}":_` : "_Your first mate's answer:_";
  return `${head}\n${words.replace(/\*\*/g, "*").trim() || "Okay."}`;
}

/**
 * The last line of every message served from the queue: exactly what the captain can send back, and how many
 * more messages wait. Words in a card's Slack thread go to that card; words in the direct message go to the
 * first mate.
 */
export function replyLine(to: "card" | "first mate", choices: Choice[] = [], more = 0): string {
  const what =
    to === "first mate"
      ? "Reply with words for your first mate"
      : choices.length > 0
        ? "Reply in this thread with a number to choose or with words for the card"
        : "Reply in this thread with words for the card";
  return `_${what}${more > 0 ? `, or k for the next message (${more} waiting)` : ""}._`;
}

/** Who wrote a line in a card's thread, in the captain's words, by the app's name for the writer. */
const WROTE: Record<string, string> = { crewmate: "the crewmate", firstmate: "your first mate", host: "Infinitary" };

/** Maps a captain's reply to a choice by its number, label or button id; undefined when it names none. */
export function choiceOf(reply: string, choices: Choice[]): Choice | undefined {
  const word = reply.trim().replace(/[.!]+$/, "").toLowerCase();
  if (/^\d+$/.test(word)) return choices[Number(word) - 1];
  return choices.find((c) => c.label.trim().toLowerCase() === word || c.id.toLowerCase() === word);
}

/** Slack's escapes and link wrappers undone, so the first mate reads what the captain typed. */
export function plain(text: string): string {
  return text
    .replace(/<(https?:[^>|]+)(?:\|[^>]*)?>/g, "$1")
    .replace(/<mailto:([^>|]+)(?:\|[^>]*)?>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const SENTENCE_CHARS = 300;

/** Splits words into short sentences. One holding a link is never cut, so the link still opens. */
export function sentencesOf(words: string): string[] {
  const out: string[] = [];
  for (const line of words.split(/\n+/)) {
    // A digit before the full stop is a list number or a figure, not a sentence's end.
    for (const part of line.split(/(?<=[^\s\d][.!?])\s+/)) {
      let sentence = part.replace(/\s+/g, " ").replace(/\*\*/g, "*").trim();
      if (!sentence) continue;
      if (sentence.length > SENTENCE_CHARS && !/https?:\/\//.test(sentence))
        sentence = `${sentence.slice(0, SENTENCE_CHARS - 3).trimEnd()}...`;
      out.push(sentence);
    }
  }
  return out;
}

/** A bare go-ahead asks for the next waiting line; it is not words for the first mate. */
export function isGoAhead(text: string): boolean {
  return /^(ok|okay|k|kk|next|more|go on|continue|:\+1:(:skin-tone-\d:)?|\u{1F44D})[.!]*$/iu.test(text.trim());
}

function waitingNote(count: number): string {
  return count > 0 ? `\n_${count} more waiting - reply k._` : "";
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

/** A captain message still owed an answer. */
export type Heard = {
  ts: string;
  text: string;
  /** Set for words typed in a card's thread. */
  card?: string;
  thread?: string;
  /** When the words were handed to the first mate, in ms; unset until they were. */
  said?: number;
  /** The conversation round that holds these words, once seen. */
  round?: string;
  /** The captain was told this one is still being worked on, or kept by a paused first mate. */
  nudged?: boolean;
  /** The card's text when the captain typed a choice: a changed card is never pressed with words meant for the old one. */
  hash?: string;
  /** The "Sent" line Slack holds for these words, rewritten as the answer comes. */
  sentTs?: string;
  /** The captain was told this message is stalled. */
  alarmed?: boolean;
  /** Why the app last did not take it. */
  why?: string;
};

/**
 * A message ready to post, held until the captain says next. A decision is a card with choices; an update is a
 * note or a card author's thread line; an answer is a whole answer of the first mate's. `card` names the card it
 * belongs to: a line with `thread` goes in that card's thread, any other posts the card itself. The Reply line,
 * and for a thread line the card's own first line, are added when it is posted.
 */
export type Line = {
  kind: "answer" | "decision" | "update";
  text: string;
  card?: string;
  thread?: boolean;
  choices?: Choice[];
  /** How many lines the card's thread held when the line was rendered: later ones follow the card to Slack. */
  threadLines?: number;
  /** Who wrote a thread line, in words. */
  from?: string;
};

/** What "next" brings first: answers to the captain, then decisions, then updates; the oldest first within each. */
const RANK: Record<Line["kind"], number> = { answer: 0, decision: 1, update: 2 };

/** Lines saved before they were rendered: a bare card is dropped, and the next card read renders it again. */
function lineOf(saved: any): Line | undefined {
  if (saved && typeof saved.kind === "string") return saved as Line;
  if (saved && typeof saved.text === "string") return { kind: "answer", text: saved.text };
  if (saved && typeof saved.line === "string" && saved.card) return { kind: "update", card: saved.card, thread: true, text: saved.line };
  return undefined;
}

export type State = {
  cards: Record<string, CardEntry>;
  cursor?: string;
  channel?: string;
  /** The newest captain message taken in; the sweep reads Slack from a little before it. */
  heard?: string;
  /** Slack is never read back past this: what came before was handled, or predates the bridge. */
  floor?: string;
  /** Recently taken-in messages, so one delivered twice is passed on once. */
  taken: string[];
  inbox: Heard[];
  outbox: Line[];
  /** The bridge sent the last line, or owes an answer: nothing unasked goes out until the captain replies. */
  waiting?: boolean;
  /** The newest conversation round whose reply Slack got: a reply that answers several messages goes out once. */
  told?: { at: number; id: string };
};

export function loadState(file: string): State {
  let saved: Partial<State> & { lastHandled?: string } = {};
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // No state yet, or an unreadable one: start empty.
  }
  const { lastHandled, outbox, ...rest } = saved;
  // A file from before the sweep names only its last handled message: nothing older is read again.
  const heard = rest.heard ?? lastHandled;
  return {
    cards: {},
    taken: [],
    inbox: [],
    outbox: [],
    ...rest,
    outbox: ((outbox ?? []) as unknown[]).flatMap((one) => lineOf(one) ?? []),
    ...(heard ? { heard, floor: rest.floor ?? heard } : {}),
  };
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

// Longer than the command's own longest wait (50 s), so only a hung call is cut: across a sleep one hangs for many minutes.
const AXI_TIMEOUT_MS = 75_000;

/** Runs the command. Words after `--` are never read as flags, so `--json` goes before it. */
export function axiOf(command: string): Axi {
  return async (args) => {
    const at = args.indexOf("--");
    const full = at < 0 ? [...args, "--json"] : [...args.slice(0, at), "--json", ...args.slice(at)];
    try {
      const { stdout } = await run(command, full, { maxBuffer: 16 * 1024 * 1024, timeout: AXI_TIMEOUT_MS });
      return stdout.trim() ? JSON.parse(stdout) : {};
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; message: string };
      throw new Error(redact(`${args[0]} failed: ${e.stdout || e.stderr || e.message}`.slice(0, 400)));
    }
  };
}

// ---- Slack ----

export type Web = (method: string, body: Record<string, unknown>) => Promise<Record<string, any>>;

// A call to Slack that never returns would hold every later line behind it.
const SLACK_TIMEOUT_MS = 30_000;

/**
 * Every Slack method reads form-encoded arguments, and some (conversations.replies) read nothing else: a JSON
 * body is ignored there and the call fails. JSON is kept for the calls that carry blocks, where Slack asks for it.
 */
export function webOf(token: string, base: string): Web {
  return async (method, body) => {
    const plainValues = Object.values(body).every((value) => typeof value !== "object");
    const form = new URLSearchParams(
      Object.entries(body).flatMap(([key, value]) => (value === undefined ? [] : [[key, String(value)]])),
    );
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${base}/${method}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": plainValues ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
        },
        body: plainValues ? form.toString() : JSON.stringify(body),
        signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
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

/** The app's own words from a failed command's output: the line after "error:". */
function reasonOf(why: string): string {
  return /error: ([^\n]*)/.exec(why)?.[1]?.trim() || why.slice(0, 120);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- the bridge ----

export type Options = {
  who: Who;
  web: Web;
  axi: Axi;
  stateFile: string;
  log: (line: string) => void;
  /** Milliseconds between looks for the first mate's answers. */
  replyPollMs?: number;
  /** A message unanswered this long gets one line saying the first mate is still working. */
  nudgeMs?: number;
  /** Longest wait for an answer before telling the captain none came. */
  replyGiveUpMs?: number;
  /** Told whether a fresh message waits on the first mate: a sleeping computer cannot answer it. */
  awake?: (owed: boolean) => void;
};

type CardRow = { id: string; title: string; from?: string };
type Reply = { text: string; words?: string; eligibility?: string; withdrawn?: boolean };
type Round = { id: string; at: number; kind: string; you?: string; reply?: Reply | null };

/** The app's own order of rounds: a later time, then the greater id. */
const isNewer = (round: Round, than?: { at: number; id: string }) =>
  !than || round.at > than.at || (round.at === than.at && round.id > than.id);

// How far before the newest taken-in message the sweep reads, to find one the socket skipped.
const SWEEP_OVERLAP_S = 30 * 60;
// A missed message this old was not merely in flight: the connection had stopped delivering.
const STALE_AFTER_S = 60;
// The app's clock stamps a round a moment before or after the bridge's own note of sending.
const CLOCK_SLACK_MS = 5000;
const KEEP_TRYING_MS = 24 * 60 * 60 * 1000;
const GIVE_UP_MS = 30 * 60 * 1000;
// A typed choice is pressed only soon after it was typed; later, the captain no longer knows what it would decide.
const CHOICE_FRESH_MS = 2 * 60 * 1000;
const STALL_MS = 3 * 60 * 1000;
const CARD_CLOSED = "That card is closed. Send your words as a new message instead.";

export class Bridge {
  state: State;
  private chain: Promise<void> = Promise.resolve();
  /** The serve lane: what the captain asks for by a word runs here, never behind the slow jobs of `chain`. */
  private lane: Promise<void> = Promise.resolve();
  /** Messages a pass-on is working on right now, so the lane and the chain never pass one on twice. */
  private busy = new Set<Heard>();
  private collecting = false;
  private toldUnreachable = false;
  private lastError = new Map<string, string>();
  private stale = false;
  private started = Date.now();

  private o: Options;

  constructor(o: Options) {
    this.o = o;
    this.state = loadState(o.stateFile);
  }

  private save() {
    saveState(this.o.stateFile, this.state);
  }

  /** Runs short jobs one at a time, so words reach the first mate in order and two lines never race out. */
  private queue(job: () => Promise<void>) {
    this.chain = this.chain.then(job).catch((e) => this.o.log(`error: ${redact(String(e.message ?? e))}`));
    return this.chain;
  }

  /** Runs a job on the serve lane, in order with the other lane jobs; its failure is logged, not thrown. */
  private onLane<T>(job: () => Promise<T>): Promise<T | undefined> {
    const next = this.lane.then(job);
    this.lane = next.then(
      () => {},
      (e) => this.o.log(`error: ${redact(String(e.message ?? e))}`),
    );
    return next.catch(() => undefined);
  }

  /** Resolves once every taken-in message is answered or given up on. */
  async idle() {
    do {
      await this.chain;
      await this.lane;
      if (this.collecting) await sleep(this.o.replyPollMs ?? 2000);
    } while (this.collecting);
    await this.chain;
    await this.lane;
  }

  /** True once after a sweep found a message a live connection should have delivered. */
  takeStale(): boolean {
    const was = this.stale;
    this.stale = false;
    return was;
  }

  /**
   * Called for each Socket Mode events_api payload. A go-ahead, a typed choice and the "Sent" line run on the
   * serve lane at once; only the call to the first mate waits in the chain.
   */
  handleEvent(event: SlackEvent, teamId?: string) {
    if (!acceptsEvent(event, teamId, this.o.who)) {
      this.o.log(`ignored an event: type=${event.type} subtype=${event.subtype ?? ""}`);
      return Promise.resolve();
    }
    const heard = this.hear(event);
    if (!heard) return Promise.resolve();
    const reacted = this.react(heard, Date.now());
    if (heard.goAhead || heard.choice) return reacted;
    return Promise.all([reacted, this.queue(() => this.work())]).then(() => {});
  }

  /** The sweep's way in: the same intake, with the call to the first mate left to the sweep's own work. */
  private async take(event: SlackEvent) {
    const heard = this.hear(event);
    if (heard) await this.react(heard, Date.now());
  }

  /** Takes a message in, with no waiting: saved before anything is sent, so a failure still knows the captain asked. */
  private hear(event: SlackEvent): { item?: Heard; goAhead: boolean; choice: boolean; thread?: string } | undefined {
    const ts = event.ts as string;
    const { state } = this;
    if (state.taken.includes(ts) || (state.floor !== undefined && Number(ts) <= Number(state.floor))) {
      this.o.log(`already heard ${ts}, or it is older than where the bridge began`);
      return undefined;
    }
    state.taken.push(ts);
    if (state.taken.length > 300) state.taken.shift();
    if (state.heard === undefined || Number(ts) > Number(state.heard)) state.heard = ts;
    state.floor ??= ts;
    state.channel = event.channel as string;
    const text = plain(event.text as string).trim();
    const card = event.thread_ts
      ? Object.entries(state.cards).find(([, c]) => c.ts === event.thread_ts)?.[0]
      : undefined;
    this.o.log(`heard ${ts}${card ? " in a card's thread" : ""}`);
    const choice = card !== undefined && choiceOf(text, state.cards[card]?.choices ?? []) !== undefined;
    if (isGoAhead(text) && !choice) {
      this.save();
      return { goAhead: true, choice: false, thread: event.thread_ts };
    }
    let item: Heard;
    if (card) {
      item = { ts, text, card, thread: event.thread_ts, hash: state.cards[card]?.hash };
    } else {
      // New words end the answer before them: still unread, it is stale.
      state.outbox = state.outbox.filter((line) => line.kind !== "answer");
      item = { ts, text };
      state.waiting = true;
    }
    state.inbox.push(item);
    this.save();
    return { item, goAhead: false, choice };
  }

  /** What the captain's word asks for right now, on the serve lane. */
  private async react(heard: { item?: Heard; goAhead: boolean; choice: boolean; thread?: string }, since: number) {
    const item = heard.item;
    if (heard.goAhead) {
      await this.onLane(() => this.serve(since, heard.thread));
    } else if (item && heard.choice) {
      await this.onLane(async () => {
        await this.passOn(item);
        await this.pumpNow();
      });
    } else if (item && !item.card) {
      await this.onLane(() => this.sent(item));
    }
  }

  /** "next": posts the top waiting line from memory, or says none waits. No command call is made. */
  private async serve(since: number, thread?: string) {
    // The captain replied: the line they hold is read.
    this.state.waiting = false;
    if (!(await this.deliver())) {
      const channel = this.state.channel ?? (await this.openChannel());
      await this.post(channel, "Nothing waiting.", thread);
    }
    this.o.log(`served next in ${Date.now() - since} ms`);
  }

  /** The instant line for words that go to the first mate; its answer later rewrites it. */
  private async sent(item: Heard) {
    const sent = await this.send("Sent.");
    item.sentTs = sent.ts;
    this.save();
  }

  /**
   * Passes on each taken-in message. One the app cannot take right now stays for the next try, and holds back only
   * the later messages of its own stream (the direct messages, or one card's thread): the first mate still reads
   * each stream in order, and one stuck card cannot hold up the rest.
   */
  private async work() {
    const blocked = new Set<string>();
    for (const item of [...this.state.inbox]) {
      if (item.said !== undefined || this.busy.has(item)) continue;
      const stream = item.card ?? "";
      if (blocked.has(stream)) continue;
      if (!(await this.passOn(item))) blocked.add(stream);
    }
    this.save();
    await this.alarm();
    try {
      await this.pump();
    } finally {
      this.collectSoon();
    }
  }

  /** Passes one message on. False when the app cannot take it yet: it stays, and holds back its own stream. */
  private async passOn(item: Heard): Promise<boolean> {
    if (item.said !== undefined || this.busy.has(item)) return true;
    this.busy.add(item);
    try {
      if (item.card) await this.cardWords(item);
      else await this.say(item);
      this.toldUnreachable = false;
      this.lastError.delete(item.ts);
      return true;
    } catch (e) {
      const why = redact(String((e as Error).message ?? e));
      // The same failure every half minute is one line, not hundreds.
      if (this.lastError.get(item.ts) !== why) this.o.log(`could not pass on ${item.ts}: ${why}`);
      this.lastError.set(item.ts, why);
      item.why = reasonOf(why);
      const tooOld = Date.now() - Number(item.ts) * 1000 > KEEP_TRYING_MS;
      if (/No open card/.test(why)) {
        this.drop(item);
        await this.send(CARD_CLOSED, item.thread);
        return true;
      }
      if (/code: REFUSED/.test(why)) {
        // The app's own answer: asking again repeats it, and a later success would act on stale words.
        this.drop(item);
        await this.send(`Infinitary did not take that choice: ${reasonOf(why)} Open the card on your Mac.`, item.thread);
        return true;
      }
      if (/VALIDATION_ERROR/.test(why) || tooOld) {
        this.drop(item);
        await this.send("I could not pass that message on.", item.thread);
        return true;
      }
      if (!this.toldUnreachable && /NO_CHANNEL|could not reach|timed out|ETIMEDOUT/i.test(why)) {
        this.toldUnreachable = true;
        await this.send("I cannot reach your first mate right now. I will pass your message on when I can.", item.thread);
      }
      return false;
    } finally {
      this.busy.delete(item);
    }
  }

  /** Once, tells the captain what holds the oldest message that has waited too long to be passed on. */
  private async alarm() {
    const stuck = this.state.inbox.find((item) => item.said === undefined);
    if (!stuck || Date.now() - Number(stuck.ts) * 1000 < STALL_MS || stuck.alarmed) return;
    stuck.alarmed = true;
    this.save();
    const why = stuck.why ?? "the first mate has not taken it yet";
    this.o.log(`stalled: ${stuck.ts} has waited over ${STALL_MS / 60_000} minutes: ${why}`);
    await this.send(`Your message "${stuck.text.slice(0, 60)}" has not reached your first mate for over ${STALL_MS / 60_000} minutes. Holding it: ${why}`);
  }

  private drop(item: Heard) {
    this.state.inbox = this.state.inbox.filter((one) => one !== item);
    this.save();
  }

  private async say(item: Heard) {
    item.said = Date.now();
    this.save();
    try {
      await this.o.axi(["say", "--", item.text]);
    } catch (e) {
      // The command can fail after the app took the words; only their round in the conversation proves it did.
      const round = await this.rounds().then((rounds) => this.roundOf(item, rounds), () => undefined);
      if (!round) {
        delete item.said;
        throw e;
      }
    }
    this.o.log(`passed ${item.ts} to the first mate`);
  }

  private async cardWords(item: Heard) {
    const id = item.card as string;
    const entry = this.state.cards[id];
    if (!entry || entry.closed) {
      await this.send(CARD_CLOSED, item.thread);
      this.drop(item);
      return;
    }
    const choice = choiceOf(item.text, entry.choices ?? []);
    if (choice) {
      if (Date.now() - Number(item.ts) * 1000 > CHOICE_FRESH_MS || (item.hash !== undefined && item.hash !== entry.hash)) {
        this.drop(item);
        await this.send("I did not press that choice: it came too long ago or the card changed since. Answer again on the current card.", item.thread);
        return;
      }
      await this.o.axi(["card", "act", id, choice.id]);
      this.drop(item);
      this.o.log(`pressed a choice for ${item.ts}`);
      const chose = `Chose: ${choice.label}${confirmedOnMac(choice) ? ". Now confirm it on your Mac with Touch ID or your password." : ""}`;
      if (this.state.outbox.length === 0) {
        await this.send(chose, item.thread);
        return;
      }
      // The next waiting line is this reply's one answer, so the choice is confirmed on the card's own line.
      await this.edit(entry.ts, `${entry.hash}\n_${chose}_`);
      this.state.waiting = false;
    } else {
      await this.o.axi(["card", "reply", id, "--", item.text]);
      this.drop(item);
      this.o.log(`passed ${item.ts} to its card`);
      if (entry.choices?.length)
        await this.send("Sent as a reply. To decide, answer with a number or a label from the list.", item.thread);
      else this.state.waiting = false;
    }
  }

  private async rounds(): Promise<Round[]> {
    const answer = await this.o.axi(["api", "inf:conversation:thread", '{"limit":50}']);
    const rounds = findKey(answer, "rounds");
    return Array.isArray(rounds) ? (rounds as Round[]) : [];
  }

  /** The conversation round holding this message's words, claimed so no other message takes its answer. */
  private roundOf(item: Heard, rounds: Round[]): Round | undefined {
    if (item.round) return rounds.find((r) => r.id === item.round);
    const claimed = new Set(this.state.inbox.map((one) => one.round));
    // Rounds come newest first; the oldest match is taken, so two messages with the same words keep their order.
    const found = [...rounds].reverse().find(
      (r) =>
        r.kind === "message" &&
        r.you?.trim() === item.text &&
        r.at >= (item.said as number) - CLOCK_SLACK_MS &&
        !claimed.has(r.id),
    );
    if (found) item.round = found.id;
    return found;
  }

  /** Looks for the first mate's answers while any message waits on one. */
  private collectSoon() {
    if (this.collecting || !this.state.inbox.some((item) => item.said !== undefined)) return;
    this.collecting = true;
    void (async () => {
      try {
        while (this.state.inbox.some((item) => item.said !== undefined)) {
          this.o.awake?.(this.waited() < GIVE_UP_MS);
          await sleep(this.pollMs());
          await this.queue(() => this.collect());
        }
      } finally {
        this.collecting = false;
        this.o.awake?.(false);
      }
    })();
  }

  /** How long ago the newest waiting message was handed to the first mate, in ms. */
  private waited(): number {
    const said = this.state.inbox.flatMap((item) => (item.said === undefined ? [] : [item.said]));
    return Date.now() - Math.max(...said);
  }

  /** Looks often while an answer is fresh, and seldom while a paused first mate keeps a message for hours. */
  private pollMs(): number {
    const base = this.o.replyPollMs ?? 2000;
    const age = this.waited();
    return age < 2 * 60_000 ? base : age < GIVE_UP_MS ? base * 5 : base * 30;
  }

  private async collect() {
    const waiting = this.state.inbox.filter((item) => item.said !== undefined);
    if (waiting.length === 0) return;
    const rounds = await this.rounds();
    // A receipt from a paused first mate is not its answer: that comes when it is back.
    const kept = (reply?: Reply | null) => reply?.eligibility === "queued";
    for (const item of waiting) {
      const round = this.roundOf(item, rounds);
      const reply = round?.reply;
      const age = Date.now() - (item.said as number);
      // The app keeps a turn's reply beside the newest message that turn read. So this message's answer is the
      // oldest reply at or after its own round: its own, or the one beside a later message, also one the captain
      // typed in the app itself. The line the app writes beside a message taken back is no turn's answer.
      const by =
        round &&
        rounds
          .slice(0, rounds.indexOf(round) + 1)
          .findLast((r) => r.reply && !kept(r.reply) && (r === round || !r.reply.withdrawn));
      if (by?.reply) {
        // One reply can answer several messages: Slack gets it once. A plain okay is a fine answer.
        if (isNewer(by, this.state.told)) {
          this.addAnswer(answerText(by.you, by.reply.words ?? by.reply.text));
          this.state.told = { at: by.at, id: by.id };
        }
        await this.tell([item], `Answer ready, reply k (${this.state.outbox.length} waiting).`);
        this.drop(item);
        this.o.log(
          by === round
            ? `answered ${item.ts} after ${Math.round(age / 1000)} s`
            : `answered ${item.ts} by the reply to a later message`,
        );
      } else if (age > (kept(reply) ? KEEP_TRYING_MS : (this.o.replyGiveUpMs ?? GIVE_UP_MS))) {
        // One line for a burst nobody answered, not one per message.
        if (this.state.inbox.filter((one) => one.said !== undefined).length === 1)
          await this.send("Your first mate has not answered that yet. Ask again in a bit.");
        this.drop(item);
        this.o.log(`gave up on ${item.ts}`);
      } else if (!waiting.some((one) => one.nudged) && (reply || age > (this.o.nudgeMs ?? 45 * 1000))) {
        // One sign of life for a burst, not one per message.
        await this.tell(waiting, (reply ? sentencesOf(reply.text)[0] : undefined) ?? "Working on it.");
        item.nudged = true;
      }
    }
    this.save();
  }

  /** Queues a whole answer ahead of other lines, in place of an earlier answer still unread. */
  private addAnswer(text: string) {
    const { state } = this;
    state.outbox = [...state.outbox.filter((line) => line.kind !== "answer"), { kind: "answer", text }];
    this.save();
  }

  /** Rewrites the "Sent" lines of these messages; with none to rewrite, posts the words as a line. */
  private async tell(items: Heard[], words: string) {
    // The lane posts the "Sent" lines, so one still on its way is waited for.
    await this.lane;
    const lines = items.flatMap((item) => (item.sentTs ? [item.sentTs] : []));
    if (lines.length === 0) await this.send(words);
    for (const ts of lines) await this.edit(ts, words);
  }

  /** Posts one line; everything else then waits for the captain's reply. */
  private async send(words: string, threadTs?: string, stillWaiting = this.state.outbox.length) {
    const channel = this.state.channel ?? (await this.openChannel());
    const sent = await this.post(channel, `${words}${waitingNote(stillWaiting)}`, threadTs);
    this.state.waiting = true;
    this.save();
    return sent;
  }

  /** Sends the next waiting line, unless the captain already holds an unanswered one. True when a line went out. */
  private pump(): Promise<boolean> {
    return this.onLane(() => this.pumpNow()).then(Boolean);
  }

  private async pumpNow(): Promise<boolean> {
    return this.state.waiting ? false : this.deliver();
  }

  /**
   * Posts the top waiting line: answers first, then decisions, then updates. It needs nothing from Infinitary, so
   * it is quick. A line whose card has closed is dropped, never posted. True when a line went out.
   */
  private async deliver(): Promise<boolean> {
    const { state } = this;
    for (;;) {
      const at = state.outbox.reduce(
        (best, line, i) => (best < 0 || RANK[line.kind] < RANK[(state.outbox[best] as Line).kind] ? i : best),
        -1,
      );
      if (at < 0) return false;
      const [line] = state.outbox.splice(at, 1) as [Line];
      const entry = line.card ? state.cards[line.card] : undefined;
      if (line.thread ? !entry || entry.closed : line.card !== undefined && entry !== undefined) {
        this.o.log("dropped a waiting line: its card closed or was already sent");
        this.save();
        continue;
      }
      const left = state.outbox.length;
      // Held before the first wait, so no other line goes out beside this one.
      const was = state.waiting;
      state.waiting = true;
      try {
        const sent = await this.send(this.rendered(line, entry, left), line.thread ? entry?.ts : undefined, 0);
        if (line.card && !line.thread)
          state.cards[line.card] = { ts: sent.ts, hash: line.text, threadLines: line.threadLines ?? 0, choices: line.choices ?? [] };
      } catch (e) {
        state.outbox.splice(at, 0, line);
        state.waiting = was;
        this.save();
        throw e;
      }
      this.save();
      this.o.log(`sent a waiting line, ${left} left`);
      return true;
    }
  }

  /**
   * A queued line as the captain reads it: what it is about first, then all of it, then the Reply line. A thread
   * line is posted in its card's thread, so it carries the card's own first line: alone in a phone's thread view,
   * it still says which card it belongs to.
   */
  private rendered(line: Line, entry: CardEntry | undefined, left: number): string {
    if (line.thread) {
      const head = (entry?.hash ?? "").split("\n")[0];
      const from = line.from ? `_From ${line.from}:_\n` : "";
      return `${head}\n${from}${line.text}\n\n${replyLine("card", entry?.choices, left)}`;
    }
    if (line.card) return `${line.text}\n\n${replyLine("card", line.choices, left)}`;
    return `${line.text}\n\n${replyLine("first mate", [], left)}`;
  }

  private async openCards(): Promise<CardRow[]> {
    return ((await this.o.axi(["card", "list"])) as { cards?: CardRow[] }).cards ?? [];
  }

  /** A card's choices and its whole words, as the app's command shows them. */
  private async shownOf(id: string): Promise<{ choices: Choice[]; body: string }> {
    const shown = (await this.o.axi(["card", "show", id, "--full"])) as { actions?: Choice[]; body?: string };
    const choices = (shown.actions ?? []).map((a) => ({ id: a.id, label: a.label, ...(a.recommended ? { recommended: true } : {}) }));
    return { choices, body: shown.body ?? "" };
  }

  private async threadOf(id: string): Promise<{ who: string; text: string }[]> {
    return ((await this.o.axi(["card", "thread", id])) as { replies?: { who: string; text: string }[] }).replies ?? [];
  }

  private blocks(words: string) {
    return blocksOf(words).map((text) => ({ type: "section", text: { type: "mrkdwn", text } }));
  }

  private async post(channel: string, words: string, threadTs?: string) {
    return this.o.web("chat.postMessage", {
      channel,
      text: words.slice(0, 3000),
      ...(threadTs ? { thread_ts: threadTs } : {}),
      blocks: this.blocks(words),
    });
  }

  /** Rewrites a line already in Slack, which tells the captain nothing new and so needs no reply. */
  private async edit(ts: string, words: string) {
    const channel = this.state.channel ?? (await this.openChannel());
    await this.o.web("chat.update", { channel, ts, text: words.slice(0, 3000), blocks: this.blocks(words) });
  }

  /** Holds each new card and thread line for its turn, rewrites revised cards in place and marks ended ones. */
  syncCards() {
    return this.queue(() => this.syncNow());
  }

  /** Renders each new card into a ready line, rewrites revised cards in place and marks ended ones. */
  private async syncNow() {
    const { state } = this;
    const rows = await this.openCards();
    const open = new Set(rows.map((c) => c.id));
    for (const row of rows) {
      const known = state.cards[row.id];
      if (!known) {
        // Lines already in the card's thread are part of what the card says now; only later ones follow it to Slack.
        const { choices, body } = await this.shownOf(row.id);
        const threadLines = (await this.threadOf(row.id)).length;
        const ready: Line = {
          kind: choices.length > 0 ? "decision" : "update",
          text: cardText(row, choices, body),
          card: row.id,
          choices,
          threadLines,
        };
        // Looked up after the waits: the line may have been posted, or already queued, meanwhile.
        const queued = state.outbox.find((line) => line.card === row.id && !line.thread);
        if (queued) Object.assign(queued, ready);
        else if (!state.cards[row.id]) state.outbox.push(ready);
        this.save();
        continue;
      }
      const { choices, body } = await this.shownOf(row.id);
      const text = cardText(row, choices, body);
      if (known.hash !== text) {
        await this.edit(known.ts, `${text}\n\n${replyLine("card", choices)}`);
        known.hash = text;
        known.choices = choices;
      }
      const lines = await this.threadOf(row.id);
      for (const line of lines.slice(known.threadLines)) {
        if (line.who !== "captain")
          state.outbox.push({ kind: "update", card: row.id, thread: true, text: line.text, ...(WROTE[line.who] ? { from: WROTE[line.who] } : {}) });
        known.threadLines++;
      }
      this.save();
    }
    for (const [id, entry] of Object.entries(state.cards)) {
      if (open.has(id) || entry.closed) continue;
      await this.edit(entry.ts, `${entry.hash}\n\n_This card is closed._`);
      entry.closed = true;
      this.save();
    }
    const before = state.outbox.length;
    state.outbox = state.outbox.filter((line) => line.card === undefined || open.has(line.card));
    if (state.outbox.length < before) this.o.log(`dropped ${before - state.outbox.length} waiting lines: their cards closed`);
    this.save();
    await this.pump();
  }

  private async openChannel(): Promise<string> {
    const res = await this.o.web("conversations.open", { users: this.o.who.memberId });
    this.state.channel = res.channel.id as string;
    this.save();
    return this.state.channel;
  }

  /**
   * Reads back what the captain sent that the connection did not deliver: after a start, after each
   * reconnect and every ten minutes. Slack redelivers a missed event for only about five minutes.
   * After a new connection, finding what the old one missed is expected and asks for no other.
   */
  sweep(afterConnect = false) {
    return this.queue(() => this.sweepNow(afterConnect));
  }

  private async sweepNow(afterConnect: boolean) {
    const { state } = this;
    const channel = state.channel ?? (await this.openChannel());
    if (state.heard === undefined) {
      // First run: listen from when the bridge started, never replay the direct message's past.
      state.heard = state.floor = (this.started / 1000).toFixed(6);
      this.save();
    }
    const oldest = Math.max(Number(state.heard) - SWEEP_OVERLAP_S, Number(state.floor ?? 0)).toFixed(6);
    const found = [...(((await this.o.web("conversations.history", { channel, oldest, limit: 200 })).messages ?? []) as SlackEvent[])];
    for (const entry of Object.values(state.cards)) {
      if (entry.closed) continue;
      try {
        const thread = await this.o.web("conversations.replies", { channel, ts: entry.ts, oldest, limit: 200 });
        found.push(...((thread.messages ?? []) as SlackEvent[]).filter((m) => m.ts !== entry.ts));
      } catch (e) {
        // One thread Slack will not read must not stop the read-back of the direct message and the other threads.
        this.o.log(`could not read a card's thread: ${redact(String((e as Error).message ?? e))}`);
      }
    }
    const missed = found
      .map((m) => ({ ...m, type: "message", channel_type: "im", channel }))
      .filter((m) => acceptsEvent(m, this.o.who.teamId, this.o.who) && !state.taken.includes(m.ts as string))
      .filter((m) => Number(m.ts) > Number(state.floor ?? 0))
      .sort((a, b) => Number(a.ts) - Number(b.ts));
    if (missed.length > 0) {
      this.o.log(`sweep found ${missed.length} missed`);
      if (!afterConnect && missed.some((m) => Date.now() / 1000 - Number(m.ts) > STALE_AFTER_S)) this.stale = true;
    }
    for (const message of missed) await this.take(message);
    await this.work();
  }

  /** Tries again what the app could not take earlier. */
  retry() {
    return this.queue(() => this.work());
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
  /** Called after each connection opens: whatever was sent while there was none is read back then. */
  onConnect?: () => void;
  /** True when the connection has stopped delivering and must be replaced. */
  stale?: () => boolean;
  log: (line: string) => void;
  stopped: () => boolean;
  now?: () => number;
};

// The loop looks every second; a gap this long means the computer slept, and the old connection died with it.
const SLEPT_MS = 15_000;

/**
 * Keeps one Socket Mode connection alive, opening the next before a planned refresh closes the old.
 * A connection that outlived a sleep or stopped delivering is replaced at once, not when its close is noticed.
 */
export async function socketLoop(o: SocketOptions) {
  const now = o.now ?? Date.now;
  let current: WebSocket | undefined;
  const open = async () => {
    const res = await fetch(`${o.base}/apps.connections.open`, {
      method: "POST",
      headers: { authorization: `Bearer ${o.appToken}` },
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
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
            o.onConnect?.();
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
  let looked = now();
  for (let backoff = 1000; !o.stopped(); ) {
    if (!current) {
      try {
        current = await open();
        o.log("connected to Slack");
        backoff = 1000;
        o.onConnect?.();
      } catch (e) {
        o.log(`connect failed: ${redact(String((e as Error).message))}`);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 60000);
        looked = now();
        continue;
      }
    }
    await sleep(1000);
    const gap = now() - looked;
    looked = now();
    const why = gap > SLEPT_MS ? `woke after ${Math.round(gap / 1000)} s` : o.stale?.() ? "the connection stopped delivering" : "";
    if (why && current) {
      o.log(`${why}; reconnecting`);
      const old = current;
      current = undefined;
      old.close();
    }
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

/**
 * Holds the computer awake with caffeinate for as long as asked. `-s` keeps a plugged-in Mac from sleeping,
 * also from going back to sleep out of the short wakes it takes while asleep; `-i` covers idle sleep on battery.
 * caffeinate watches the bridge's own process, so it never outlives it.
 */
function awakeBy(flags: string, log: (line: string) => void) {
  let child: ChildProcess | undefined;
  return (on: boolean) => {
    if (on && !child) {
      const started = spawn("/usr/bin/caffeinate", [flags, "-w", String(process.pid)], { stdio: "ignore" });
      started.on("error", (e) => log(`could not hold the computer awake: ${e.message}`));
      started.on("exit", () => {
        if (child === started) child = undefined;
      });
      child = started;
    } else if (!on && child) {
      child.kill();
      child = undefined;
    }
  };
}

export async function main() {
  const home = process.env.SLACK_BRIDGE_HOME ?? join(homedir(), "Library/Application Support/infinitary-slack-bridge");
  const configFile = join(home, "config.json");
  if (!existsSync(configFile)) {
    console.error(`Missing ${configFile}; see home/slack-bridge/README.md`);
    process.exit(78);
  }
  const who = JSON.parse(readFileSync(configFile, "utf8")) as Who & { stayAwake?: boolean };
  const base = process.env.SLACK_API_BASE ?? "https://slack.com/api";
  const botToken = process.env.SLACK_BRIDGE_BOT_TOKEN ?? keychain("bot-token");
  const appToken = process.env.SLACK_BRIDGE_APP_TOKEN ?? keychain("app-token");
  const log = (line: string) => console.log(`${new Date().toISOString()} ${redact(line)}`);
  // A sleeping Mac hears nothing until it next wakes. Staying awake while plugged in is the captain's to choose.
  if (who.stayAwake) {
    awakeBy("-s", log)(true);
    log("staying awake while plugged in");
  }
  const bridge = new Bridge({
    who,
    web: webOf(botToken, base),
    axi: axiOf(process.env.INFINITARY_AXI ?? "infinitary-axi"),
    stateFile: join(home, "state.json"),
    log,
    awake: awakeBy("-is", log),
  });
  let stop = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => (stop = true));
  const stopped = () => stop;
  // What was stuck in the saved state when the bridge stopped is tried, or given up on, right away.
  void bridge.retry();
  const sockets = socketLoop({
    appToken,
    base,
    onEvent: (e, t) => void bridge.handleEvent(e, t),
    onConnect: () => void bridge.sweep(true),
    stale: () => bridge.takeStale(),
    log,
    stopped,
  });
  await Promise.all([sockets, bridge.watchCards(stopped), upkeep(bridge, stopped)]);
}

const RETRY_MS = 30_000;
const SWEEP_MS = 10 * 60 * 1000;

/** Every half minute tries again what the app could not take; every ten minutes reads Slack back for missed messages. */
async function upkeep(bridge: Bridge, stopped: () => boolean) {
  for (let swept = Date.now(); !stopped(); ) {
    await sleep(RETRY_MS);
    if (Date.now() - swept >= SWEEP_MS) {
      swept = Date.now();
      await bridge.sweep();
    } else await bridge.retry();
  }
}

// launchd starts this through the ~/.dotfiles symlink; import.meta.url is the resolved path, so compare resolved paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((e) => {
    console.error(redact(String(e?.stack ?? e)));
    process.exit(1);
  });
}
