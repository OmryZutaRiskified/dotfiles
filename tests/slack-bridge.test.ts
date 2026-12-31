// Behavior checks for home/slack-bridge/bridge.ts. Each test names the intent it
// holds: the bridge's plan (the captain's own direct messages reach the first
// mate, replies and cards come back as words, nobody else is heard, a dropped
// Slack connection recovers) or a later ask of the captain's, named where used.
// Stand-ins: a first mate and card board answering as `infinitary-axi --json`
// does (the real command refuses programs Infinitary started), and a recording
// Slack Web API and socket.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  Bridge, SHORT_PREFIX, acceptsEvent, axiOf, blocksOf, cardText, gistOf, isOrder, isVoiceEvent, plain, redact, sentencesOf, socketLoop, speakable,
  quickOf, spokenOf, type Axi, type Quick, type Web,
} from "../home/slack-bridge/bridge.ts";

const who = { teamId: "T1", memberId: "U1" };
const dm = { type: "message", channel_type: "im", user: "U1", team: "T1", text: "hello", ts: "100.1", channel: "D1" };
const dir = () => mkdtempSync(join(tmpdir(), "slack-bridge-test."));
/** A Slack message time, as Slack writes it: seconds with six decimals. */
const slackTs = (secondsAgo = 0) => (Date.now() / 1000 - secondsAgo).toFixed(6);
/** Waits for a condition instead of a fixed time, so a busy computer only makes a test slower. */
const until = async (done: () => boolean) => {
  for (let i = 0; i < 10_000 && !done(); i++) await new Promise((r) => setTimeout(r, 1));
  assert.ok(done(), "waited at least ten seconds for it");
};

let said = 0;
/** The captain says next in the direct message: resolves once the bridge has answered it. */
const next = (bridge: Bridge, text = "next") => bridge.handleEvent({ ...dm, text, ts: (Date.now() / 1000 + ++said).toFixed(6) }, "T1");

/**
 * A served answer as the captain reads it: the words it answers, the whole answer, then what to reply. The test
 * "a long answer comes whole in one message" states this shape in full; `more` is how many messages still wait.
 */
const answered = (asked: string, words: string, more = 0) =>
  `_Your first mate's answer to "${asked}":_\n${words}\n\n_Reply with words for your first mate${more > 0 ? `, or k for the next message (${more} waiting)` : ""}._`;

/** Every bridge a test made. Emptied after it, so a failed test's bridge stops looking for answers and the run can end. */
const bridges: Bridge[] = [];
afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.state.inbox = [];
});

function rig(axi: Axi, extra: Record<string, unknown> = {}) {
  const calls: { method: string; body: any; ts?: string }[] = [];
  /**
   * What Slack keeps: the direct message's history, and each thread by its first message's time. `refusals` posts
   * fail first; `lost` posts are kept by Slack, but the call times out. `unreadable` threads fail with Slack's error for a thread it cannot find.
   */
  const slack = { history: [] as object[], threads: {} as Record<string, object[]>, refusals: 0, lost: 0, unreadable: new Set<string>() };
  let n = 0;
  const web: Web = async (method, body) => {
    // As the real wrapper fails when Slack answers with an error.
    if (method === "chat.postMessage" && slack.refusals > 0 && slack.refusals--) throw new Error("slack chat.postMessage: service_unavailable");
    calls.push({ method, body });
    if (method === "auth.test") return { ok: true, bot_id: "B1", user_id: "UBOT" };
    if (method === "conversations.history") return { ok: true, messages: slack.history };
    if (method === "conversations.replies") {
      if (slack.unreadable.has(body.ts as string)) throw new Error("slack conversations.replies: thread_not_found");
      return { ok: true, messages: slack.threads[body.ts as string] ?? [] };
    }
    const ts = `9${++n}.0`;
    if (method === "chat.postMessage") {
      calls.at(-1)!.ts = ts;
      if (slack.lost > 0 && slack.lost--) {
        // As Slack hands a text back: its three characters escaped, a bare domain made a link.
        const text = (body.text as string).replace(/&/g, "&amp;").replace(/\b[a-z]+\.com\b/g, "<http://$&|$&>");
        (slack.threads[body.thread_ts as string] ??= []).push({ ts, bot_id: "B1", text });
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
    }
    return { ok: true, ts, channel: { id: "D1" } };
  };
  const stateFile = (extra.stateFile as string | undefined) ?? join(dir(), "state.json");
  const bridge = new Bridge({ who, web, axi, log: () => {}, replyPollMs: 1, ...extra, stateFile });
  bridges.push(bridge);
  const posts = () => calls.filter((c) => c.method === "chat.postMessage").map((c) => c.body.text as string);
  /** What the captain's Slack shows: each line's newest words, in the order the lines were posted. */
  const shown = () => {
    const lines = new Map<string, string>();
    for (const c of calls) {
      if (c.method === "chat.postMessage") lines.set(c.ts as string, c.body.text);
      else if (c.method === "chat.update") lines.set(c.body.ts, c.body.text);
    }
    return [...lines.values()];
  };
  return { bridge, calls, posts, shown, slack, stateFile };
}

type Card = { id: string; kind: string; title: string; from: string };
type Said = { text: string; words?: string; eligibility?: string; withdrawn?: true };

/** A card's HTML as `card show` prints it: tags gone, but folded parts and HTML held as text come out as words. */
const flattened = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&").trim();

/**
 * A stand-in first mate and card board. Answer shapes follow the app's command:
 * `say` prints `{ sent, to }`, `api <request>` prints `{ channel, value }`, and
 * the conversation's rounds are newest first, each with `id`, `at`, `kind`,
 * `you` and `reply` (null until the first mate answers). The app keeps a
 * turn's reply beside the newest message it read, never beside an older one.
 */
function firstMate(answer: (words: string) => string | null = () => "On it.") {
  const mate = {
    said: [] as string[],
    asked: [] as string[][],
    rounds: [] as { id: string; at: number; kind: string; you: string; reply: Said | null; through?: string; takenBack?: true }[],
    cards: [] as Card[],
    actions: {} as Record<string, { id: string; label: string; recommended?: boolean }[]>,
    /** Each card's HTML, as the app keeps it. */
    bodies: {} as Record<string, string>,
    /** Cards drawn inside an automation's card: listed like any other, their HTML only among the places' rows. */
    inside: [] as string[],
    threads: {} as Record<string, { who: string; text: string }[]>,
    unreachable: false,
    reply(words: string, text: string) {
      (mate.rounds.find((r) => r.you === words && !r.reply) as { reply: unknown }).reply = { text };
    },
    /** Words the captain typed in the app's own message box: the same round, without the command's mark. */
    typed(words: string, reply: Said, more: { takenBack?: true } = {}) {
      mate.rounds.unshift({ id: `ask-${mate.rounds.length + 1}`, at: Date.now(), kind: "message", you: words, reply, ...more });
    },
    axi: (async (a: string[]) => {
      mate.asked.push(a);
      if (mate.unreachable) throw new Error(`${a[0]} failed: error: infinitary-axi could not reach Infinitary\ncode: NO_CHANNEL`);
      if (a[0] === "say") {
        const words = a.at(-1) as string;
        mate.said.push(words);
        const text = answer(words);
        mate.rounds.unshift({ id: `ask-${mate.rounds.length + 1}`, at: Date.now(), kind: "message", you: words, reply: text === null ? null : { text }, through: "command" });
        return { sent: "yes", to: "your first mate" };
      }
      const whole = (inside: boolean) =>
        mate.cards.filter((c) => mate.inside.includes(c.id) === inside).map((c) => ({ id: c.id, title: c.title, body: mate.bodies[c.id] ?? "" }));
      if (a[1] === "inf:cards:list") return { channel: a[1], value: whole(false) };
      if (a[1] === "inf:cards:places") return { channel: a[1], value: { places: [], rows: whole(true) } };
      if (a[0] === "api") return { channel: a[1], value: { rounds: mate.rounds } };
      if (a[1] === "list") return { cards: mate.cards };
      if (a[1] === "show") {
        // As the command prints a card: its words are cut at 1,000 characters unless asked for in full.
        const body = flattened(mate.bodies[a[2] as string] ?? "");
        const cut = a.includes("--full") || body.length <= 1000 ? body : `${body.slice(0, 1000)}... (${body.length - 1000} more characters)`;
        return { id: a[2], body: cut, actions: mate.actions[a[2] as string] ?? [] };
      }
      if (a[1] === "thread") return { replies: mate.threads[a[2] as string] ?? [] };
      return {};
    }) as Axi,
  };
  return mate;
}

/**
 * Resolves once the bridge has looked for answers a few more times: a line it should not send would be out by
 * then. `sooner` ends the wait when that line is already out, for a bridge that stops looking once it sent it.
 */
async function looksAgain(mate: ReturnType<typeof firstMate>, sooner: () => boolean = () => false) {
  const looks = () => mate.asked.filter((a) => a[1] === "inf:conversation:thread").length;
  const seen = looks();
  await until(() => sooner() || looks() > seen + 2);
}

test("only the captain's plain direct message counts", () => {
  assert.equal(acceptsEvent(dm, "T1", who), true);
  assert.equal(acceptsEvent({ ...dm, user: "U2" }, "T1", who), false);
  assert.equal(acceptsEvent(dm, "T2", who), false);
  assert.equal(acceptsEvent({ ...dm, channel_type: "channel" }, "T1", who), false);
  assert.equal(acceptsEvent({ ...dm, subtype: "message_changed" }, "T1", who), false);
  assert.equal(acceptsEvent({ ...dm, bot_id: "B1" }, "T1", who), false);
});

// The captain's ask (SCR-205): other words get an instant "Sent"; the answer joins the queue and the "Sent" line
// says so, and "next" brings it.
test("a direct message gets an instant Sent line, which becomes Answer ready, and next brings the answer", async () => {
  const mate = firstMate();
  const { bridge, posts, calls, stateFile } = rig(mate.axi);
  await bridge.handleEvent(dm, "T1");
  await bridge.idle();
  assert.deepEqual(mate.asked[0], ["say", "--", "hello"]);
  assert.deepEqual(posts(), ["Sent."]);
  const edit = calls.find((c) => c.method === "chat.update");
  assert.equal(edit?.body.ts, "91.0");
  assert.equal(edit?.body.text, "Answer ready, reply k (1 waiting).");
  await next(bridge);
  assert.deepEqual(posts(), ["Sent.", answered("hello", "On it.")]);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
});

// The goal: every message gets the first mate's answer, also when Slack cannot take the line at first.
test("a line Slack could not take stays at the top of the queue, and goes out once on the next try", async () => {
  const mate = firstMate();
  const { bridge, posts, slack } = rig(mate.axi);
  await bridge.handleEvent(dm, "T1");
  await bridge.idle();
  slack.refusals = 1;
  await next(bridge);
  assert.deepEqual(posts(), ["Sent."]);
  await next(bridge);
  assert.deepEqual(posts(), ["Sent.", answered("hello", "On it.")]);
  assert.deepEqual(mate.said, ["hello"]);
});

test("a message from someone else reaches nothing", { timeout: 30_000 }, async () => {
  const mate = firstMate();
  const { bridge, calls } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, user: "U9" }, "T1");
  assert.deepEqual(mate.asked, []);
  assert.deepEqual(calls, []);
});

// The goal: every message the captain sends gets the first mate's answer. The captain writes in bursts, and the
// app keeps a turn's reply beside the newest message it read: that one line answers the burst.
test("messages sent in a burst reach the first mate without waiting on each other, and one reply answers them all", { timeout: 30_000 }, async () => {
  const mate = firstMate(() => null);
  const { bridge, shown } = rig(mate.axi, { nudgeMs: 0 });
  await bridge.handleEvent({ ...dm, text: "one", ts: "1.1" }, "T1");
  await bridge.handleEvent({ ...dm, text: "two", ts: "2.2" }, "T1");
  await bridge.handleEvent({ ...dm, text: "three", ts: "3.3" }, "T1");
  assert.deepEqual(mate.said, ["one", "two", "three"]);
  await until(() => shown().every((line) => line === "Working on it."));
  await looksAgain(mate);
  assert.deepEqual(shown(), ["Working on it.", "Working on it.", "Working on it."]);
  mate.reply("three", "All three are filed.");
  await bridge.idle();
  assert.deepEqual(shown(), Array(3).fill("Answer ready, reply k (1 waiting)."));
  await next(bridge);
  assert.equal(shown().at(-1), answered("three", "All three are filed."));
  assert.equal(shown().length, 4);
});

// The goal: every message the captain sends gets the first mate's answer, and Slack shows it. When the captain
// typed the newest message of a turn in the app itself, the reply beside it is the only answer the Slack ones get.
test("messages answered beside a later one typed in the app get that answer in Slack, once", { timeout: 30_000 }, async () => {
  const mate = firstMate(() => null);
  const { bridge, posts } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, text: "one", ts: "1.1" }, "T1");
  await bridge.handleEvent({ ...dm, text: "two", ts: "2.2" }, "T1");
  mate.typed("three", { text: "All three are filed." });
  await bridge.idle();
  await next(bridge);
  assert.deepEqual(posts().slice(2), [answered("three", "All three are filed.")]);
  assert.deepEqual(mate.said, ["one", "two"]);
});

// The goal: every message gets the first mate's answer to it: the reply of the turn that read it, not a newer
// reply to words the captain typed in the app afterwards.
test("a message gets the reply of the turn that read it, not a newer reply to words typed in the app", { timeout: 30_000 }, async () => {
  const mate = firstMate(() => null);
  const { bridge, posts } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, text: "one", ts: "1.1" }, "T1");
  await bridge.handleEvent({ ...dm, text: "two", ts: "2.2" }, "T1");
  mate.reply("two", "One and two are filed.");
  mate.typed("three", { text: "Three is filed." });
  await bridge.idle();
  await next(bridge);
  assert.deepEqual(posts().slice(2), [answered("two", "One and two are filed.")]);
  await next(bridge);
  assert.equal(posts().at(-1), "Nothing waiting.");
});

// The goal: every message gets the first mate's answer. Beside a message the captain took back the app writes
// its own line, which no turn wrote: it answers nothing, and the real answer still comes.
test("a later message the captain took back in the app is not an answer", { timeout: 30_000 }, async () => {
  const mate = firstMate(() => null);
  const { bridge, posts } = rig(mate.axi);
  await bridge.handleEvent(dm, "T1");
  mate.typed("never mind", { text: "Reverted before your first mate read it", eligibility: "completed", withdrawn: true }, { takenBack: true });
  await looksAgain(mate);
  assert.deepEqual(posts(), ["Sent."]);
  mate.reply("hello", "Done.");
  await bridge.idle();
  await next(bridge);
  assert.deepEqual(posts(), ["Sent.", answered("hello", "Done.")]);
});

// The goal: every message gets the first mate's answer. A first mate paused on a spent allowance keeps the
// message, says so in the app's own words, and answers hours later.
test("a paused first mate's receipt is passed on once, and its answer still comes when it is back", { timeout: 30_000 }, async () => {
  const mate = firstMate(() => null);
  const { bridge, shown } = rig(mate.axi);
  const receipt = {
    text: "Your message is saved. Claude has used up its allowance (resets Fri). Your first mate answers it when the allowance resets, or choose another model for your first mate in Settings, under Intelligence.",
    eligibility: "queued",
  };
  await bridge.handleEvent({ ...dm, text: "one", ts: "1.1" }, "T1");
  await bridge.handleEvent({ ...dm, text: "two", ts: "2.2" }, "T1");
  for (const round of mate.rounds) round.reply = receipt;
  await until(() => shown().every((line) => line === "Your message is saved."));
  await looksAgain(mate);
  assert.deepEqual(shown(), ["Your message is saved.", "Your message is saved."]);
  mate.rounds[0].reply = { text: "Both are done.", eligibility: "completed" };
  await bridge.idle();
  await next(bridge);
  assert.deepEqual(shown(), ["Answer ready, reply k (1 waiting).", "Answer ready, reply k (1 waiting).", answered("two", "Both are done.")]);
});

test("a retried Slack delivery of one message is sent once", async () => {
  const mate = firstMate();
  const { bridge } = rig(mate.axi);
  await bridge.handleEvent(dm, "T1");
  await bridge.handleEvent(dm, "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, ["hello"]);
});

// The captain asked why no answer came: silence must mean nothing, so slow work says so once, then answers.
test("an answer that is slow turns the Sent line into Working on it, then Answer ready when it comes", { timeout: 30_000 }, async () => {
  const mate = firstMate(() => null);
  const { bridge, shown } = rig(mate.axi, { nudgeMs: 0 });
  await bridge.handleEvent(dm, "T1");
  await until(() => shown()[0] === "Working on it.");
  await looksAgain(mate);
  assert.deepEqual(shown(), ["Working on it."]);
  mate.reply("hello", "Done.");
  await bridge.idle();
  assert.deepEqual(shown(), ["Answer ready, reply k (1 waiting)."]);
  await next(bridge);
  assert.deepEqual(shown(), ["Answer ready, reply k (1 waiting).", answered("hello", "Done.")]);
});

// The cause of the unanswered evening was a sleeping Mac, which cannot finish an answer it owes.
test("the computer is held awake while a message waits for its answer, and released once it is answered", { timeout: 30_000 }, async () => {
  const mate = firstMate(() => null);
  const held: boolean[] = [];
  const { bridge } = rig(mate.axi, { awake: (owed: boolean) => held.push(owed) });
  await bridge.handleEvent(dm, "T1");
  await looksAgain(mate);
  assert.deepEqual([...new Set(held)], [true]);
  mate.reply("hello", "Done.");
  await bridge.idle();
  assert.equal(held.at(-1), false);
});

// The captain's ask: one sentence is not the full picture. An answer comes whole in one message: first the words
// it answers, then all of it, then what to reply. Unread when the captain sends new words, it is dropped.
test("a long answer comes whole in one message, and new words drop an answer still unread", async () => {
  const mate = firstMate((words) =>
    words === "status?" ? "I filed it. The fix is in review.\n\nIt merges after your **click**." : "Okay.",
  );
  const { bridge, posts } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, text: "status?", ts: "1.1" }, "T1");
  await bridge.idle();
  assert.deepEqual(posts(), ["Sent."]);
  await next(bridge, "ok");
  assert.equal(
    posts().at(-1),
    '_Your first mate\'s answer to "status?":_\nI filed it. The fix is in review.\n\nIt merges after your *click*.\n\n_Reply with words for your first mate._',
  );
  await bridge.handleEvent({ ...dm, text: "and the docs?", ts: "2.1" }, "T1");
  await bridge.idle();
  await bridge.handleEvent({ ...dm, text: "thanks", ts: "3.1" }, "T1");
  await bridge.idle();
  await next(bridge);
  assert.equal(posts().at(-1), answered("thanks", "Okay."));
  await next(bridge);
  assert.equal(posts().at(-1), "Nothing waiting.");
  assert.deepEqual(mate.said, ["status?", "and the docs?", "thanks"]);
});

// The captain's ask: reply just the letter k for the next line. Only the whole message counts, in either case.
test("k or K alone brings the next line as next does, and k inside other words goes to the first mate", async () => {
  const mate = firstMate((words) => (words === "status?" ? "The fix is in review." : "Okay."));
  mate.cards = [note, { id: "n2", kind: "note", title: "Rebuild finished.", from: "DOTF-16" }];
  const { bridge, posts } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, text: "status?", ts: "1.1" }, "T1");
  await bridge.idle();
  await bridge.syncCards();
  await next(bridge, "k");
  assert.equal(posts().at(-1), answered("status?", "The fix is in review.", 2));
  await next(bridge, "K");
  assert.equal(posts().at(-1)?.split("\n")[0], "*DOTF-13*: Hello world was sent.");
  await bridge.handleEvent({ ...dm, text: "k thanks", ts: "3.1" }, "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, ["status?", "k thanks"]);
});

// The captain's ask: anything long comes as a link, and a link must arrive whole to open.
test("words are cut into short sentences, but never inside a link, a list number or a figure", () => {
  const link = `https://example.com/evidence/${"a".repeat(320)}?page=2.5`;
  assert.deepEqual(sentencesOf(`See ${link} for the proof. Then reply.`), [`See ${link} for the proof.`, "Then reply."]);
  assert.deepEqual(sentencesOf("1. Merge it\n2. Wait 2.5 hours"), ["1. Merge it", "2. Wait 2.5 hours"]);
  const long = sentencesOf(`${"word ".repeat(100)}end.`)[0] as string;
  assert.equal(long.length, 300);
  assert.ok(long.endsWith("..."));
});

// The goal: every message gets an answer. Slack escapes &, < and > and wraps links; a leading dash reads as a flag to the command.
test("the captain's words reach the first mate as typed", async () => {
  assert.equal(plain("a &amp; b &lt;c&gt; <https://x.example/a|x.example/a>"), "a & b <c> https://x.example/a");
  const mate = firstMate();
  const { bridge } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, text: "- fix &amp; ship" }, "T1");
  await bridge.idle();
  assert.deepEqual(mate.asked[0], ["say", "--", "- fix & ship"]);
});

// The cause of the unanswered evening: the Mac slept, and what Slack could not deliver was never read back.
test("a message sent while the connection was down is found afterwards and answered once", async () => {
  const mate = firstMate((words) => `Answer to ${words}.`);
  const { bridge, posts, slack } = rig(mate.axi);
  const first = { ...dm, text: "before", ts: slackTs(600) };
  await bridge.handleEvent(first, "T1");
  await bridge.idle();
  const missed = { type: "message", user: "U1", team: "T1", text: "during", ts: slackTs(300) };
  // Slack lists the newest first, and the bridge's own posts among them.
  slack.history = [{ type: "message", bot_id: "B1", user: "U8", text: "Answer to before.", ts: slackTs(590) }, missed, first];
  await bridge.sweep();
  await bridge.idle();
  assert.deepEqual(mate.said, ["before", "during"]);
  // New words end the answer before them, as the captain asked: only the newest answer is left to bring.
  await next(bridge);
  assert.equal(posts().at(-1), answered("during", "Answer to during."));
  await bridge.handleEvent({ ...missed, channel_type: "im", channel: "D1" }, "T1");
  await bridge.sweep();
  await bridge.idle();
  assert.deepEqual(mate.said, ["before", "during"]);
});

// The goal: every message gets an answer, soon. A connection can stop delivering without closing or a sleep.
test("a message a live connection never delivered asks for a new connection; one found right after connecting does not", async () => {
  const mate = firstMate();
  const { bridge, slack } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, ts: slackTs(600) }, "T1");
  slack.history = [{ type: "message", user: "U1", team: "T1", text: "sent before the connection", ts: slackTs(300) }];
  await bridge.sweep(true);
  assert.equal(bridge.takeStale(), false);
  slack.history = [{ type: "message", user: "U1", team: "T1", text: "never delivered", ts: slackTs(200) }];
  await bridge.sweep();
  assert.equal(bridge.takeStale(), true);
  await bridge.idle();
  assert.deepEqual(mate.said, ["hello", "sent before the connection", "never delivered"]);
});

test("the first sweep listens from now and replays nothing older", async () => {
  const mate = firstMate();
  const { bridge, slack, stateFile } = rig(mate.axi);
  slack.history = [{ type: "message", user: "U1", team: "T1", text: "old words", ts: slackTs(3600) }];
  await bridge.sweep();
  await bridge.idle();
  assert.deepEqual(mate.said, []);
  // A state file written before the sweep existed names only its last handled message.
  writeFileSync(stateFile, JSON.stringify({ cards: {}, channel: "D1", lastHandled: slackTs(120) }));
  const upgraded = rig(mate.axi, { stateFile });
  upgraded.slack.history = [
    { type: "message", user: "U1", team: "T1", text: "new words", ts: slackTs(60) },
    { type: "message", user: "U1", team: "T1", text: "handled words", ts: slackTs(180) },
  ];
  await upgraded.bridge.sweep();
  await upgraded.bridge.idle();
  assert.deepEqual(mate.said, ["new words"]);
});

// The goal: every message gets the first mate's answer, also when the app is closed or its command is switched off.
test("while the first mate cannot be reached messages are kept, the captain is told once, and they are passed on in order later", async () => {
  const mate = firstMate((words) => `Answer to ${words}.`);
  const { bridge, posts } = rig(mate.axi);
  mate.unreachable = true;
  await bridge.handleEvent({ ...dm, text: "one", ts: slackTs(2) }, "T1");
  await bridge.handleEvent({ ...dm, text: "two", ts: slackTs(1) }, "T1");
  assert.equal(posts().filter((text) => /cannot reach/.test(text)).length, 1);
  assert.deepEqual(mate.said, []);
  mate.unreachable = false;
  await bridge.retry();
  await bridge.idle();
  assert.deepEqual(mate.said, ["one", "two"]);
  await next(bridge);
  assert.equal(posts().at(-1), answered("two", "Answer to two."));
});

test("a bridge restarted while a message waits for its answer does not send the words again", async () => {
  const mate = firstMate(() => null);
  const before = rig(mate.axi, { replyGiveUpMs: 20 });
  await before.bridge.handleEvent({ ...dm, ts: slackTs(5) }, "T1");
  await until(() => mate.said.length === 1);
  const after = rig(mate.axi, { stateFile: before.stateFile });
  mate.reply("hello", "Done.");
  await after.bridge.sweep();
  await after.bridge.idle();
  assert.deepEqual(mate.said, ["hello"]);
  await next(after.bridge);
  assert.deepEqual(after.posts(), [answered("hello", "Done.")]);
  await before.bridge.idle();
});

// Card shapes follow `infinitary-axi card list` and `card show` rows.
const decision = {
  list: { id: "c1", kind: "decision", title: "Merge the Slack bridge fix? It is ready.", from: "DOTF-13" },
  actions: [{ id: "merge", label: "Merge", recommended: true }, { id: "wait", label: "Not yet", recommended: false }],
};
const note = { id: "n1", kind: "note", title: "Hello world was sent.", from: "DOTF-13" };

function board(...cards: Card[]) {
  const mate = firstMate();
  mate.cards = cards;
  mate.actions.c1 = decision.actions;
  return mate;
}

// The captain's ask: "Never send html content in slack, only links". A card comes as one message: what it is about,
// a short plain reason, its link, its choices with the recommended one marked, then what to reply.
test("a card is one message with a short reason and its link, posted once, edited when revised, and marked closed when it ends", async () => {
  const mate = board(decision.list);
  mate.bodies.c1 =
    '<p>The <a class="inf-mono" href="https://github.com/o/r/pull/12?a=1&amp;b=2">fix</a> answers every message.</p>\n<h3>Why</h3><p>Messages <strong>waited</strong>.</p>' +
    "<pre data-inf-copy>words to copy</pre><figure><svg><text>a drawing</text></svg></figure>" +
    "<details><summary>Steps</summary><details><summary>Inner</summary>one</details><p>folded words</p></details>";
  const { bridge, calls } = rig(mate.axi);
  await bridge.syncCards();
  await bridge.syncCards();
  assert.deepEqual(calls.map((c) => c.method), ["conversations.open", "chat.postMessage"]);
  assert.equal(
    calls[1].body.text,
    "*DOTF-13*: Merge the Slack bridge fix? It is ready.\nThe fix answers every message.\nWhy\nMessages waited.\nhttps://github.com/o/r/pull/12?a=1&b=2\n\n1. Merge (recommended)\n2. Not yet\n\n_Reply in this thread with a number to choose or with words for the card._",
  );
  mate.cards = [{ ...decision.list, title: "Merge now?" }];
  await bridge.syncCards();
  assert.equal(calls.at(-1)?.method, "chat.update");
  mate.cards = [];
  await bridge.syncCards();
  assert.equal(calls.at(-1)?.method, "chat.update");
  assert.match(calls.at(-1)?.body.text, /closed/);
});

// The captain's report: the approval card for a new wiki page put that page's whole HTML in Slack. The HTML here is
// the app's own for such a card, around a made-up page.
const askedPage = (reason: string) =>
  '<dl class="inf-grants" data-inf-ask-facts><dt>Request</dt><dd>Create wiki content<details class="inf-grants-more" data-inf-ask-whole><summary>The whole request</summary>' +
  '<p>Create a wiki page.</p><div class="inf-call" data-inf-call="write"><div class="inf-call-line" data-inf-call-line>create_wiki_content</div>' +
  "<pre data-inf-call-body>{\n  &quot;value&quot;: &quot;&lt;table&gt;&lt;tr&gt;&lt;td&gt;&lt;a href=\\&quot;https://wiki.test/draft\\&quot;&gt;Draft&lt;/a&gt;&lt;/td&gt;&lt;/tr&gt;&lt;/table&gt;&quot;\n}</pre>" +
  `<p class="inf-muted">Nothing runs before your click.</p></div></details></dd><dt>Crewmate\u2019s reason</dt><dd>${reason}</dd></dl>` +
  '<dl class="inf-asks-buttons" data-inf-ask-reach><dt>Only this time</dt><dd>This one request</dd></dl><p class="inf-grants-note" data-inf-ask-still>Anything else still asks.</p>';

test("an approval card reaches Slack as the asker's reason and link, never the request it holds", async () => {
  const ask = (id: string) => ({ id: `integration-ask-${id}`, kind: "decision", title: "Allow Create wiki content on Wiki?", from: "DOTF-13" });
  const mate = board(ask("one"), ask("two"));
  mate.bodies["integration-ask-one"] = askedPage("Publishes the design draft you asked for.");
  mate.bodies["integration-ask-two"] = askedPage("Publishes the draft shown at https://wiki.test/plan.");
  mate.inside = ["integration-ask-two"];
  const { bridge, posts } = rig(mate.axi);
  await bridge.syncCards();
  await next(bridge);
  assert.deepEqual(posts(), [
    "*DOTF-13*: Allow Create wiki content on Wiki?\nPublishes the design draft you asked for.\n_The rest is on your Mac._\n\n_Reply in this thread with words for the card, or k for the next message (1 waiting)._",
    "*DOTF-13*: Allow Create wiki content on Wiki?\nPublishes the draft shown at https://wiki.test/plan.\n\n_Reply in this thread with words for the card._",
  ]);
});

// The same report, for the app's other approval cards: the first mate's own, and those listing several requests, whose
// inputs stand open on the card.
test("other approval cards give the reasons they hold, or their first words, but never a request's input", () => {
  assert.equal(
    gistOf("<p>Your first mate wants to use this action.</p><p>Create a page.</p><h3>Why, in your first mate's words</h3><blockquote>You asked for the page.</blockquote>", true),
    "You asked for the page.\n_The rest is on your Mac._",
  );
  const list = (why: string) =>
    `<p>These calls wait for you.</p><ol class="inf-asks"><li class="inf-ask"><dl class="inf-ask-input" data-inf-call-body><dt>value</dt><dd>&lt;p&gt;Draft&lt;/p&gt;</dd></dl>${why}</li></ol>`;
  assert.equal(gistOf(list('<p class="inf-ask-why">Adds the page.</p><p class="inf-ask-why">Links it.</p>'), true), "Adds the page.\nLinks it.\n_The rest is on your Mac._");
  assert.equal(gistOf(list(""), true), "These calls wait for you.\n_The rest is on your Mac._");
});

test("a long card is cut to a few sentences at a word, and says where the rest is", () => {
  const gist = gistOf(`<p>${"Slack messages could wait unanswered. ".repeat(30)}</p>`);
  assert.ok(gist.length < 450, `${gist.length} characters`);
  assert.match(gist, /^Slack messages could wait unanswered\. .*(Slack|messages|could|wait|unanswered\.)\.\.\.\n_The rest is on your Mac\._$/);
});

// The captain's ask, for words that are not a card's body: the first mate wrote links as HTML in three card threads.
// A <name> with no end tag is a placeholder the captain needs to see.
test("HTML in a thread line or an answer becomes Slack's own link and plain words", async () => {
  const mate = firstMate(() => 'It is in <a href="https://github.com/o/r/pull/7">the <b>bridge</b> fix</a>.<br><p>Run git push <branch>.</p>');
  mate.cards = [note];
  const { bridge, posts } = rig(mate.axi);
  await bridge.syncCards();
  mate.threads.n1 = [{ who: "firstmate", text: 'Send them <a href="https://github.com/o/r/pull/8">the build check</a>.' }];
  await bridge.syncCards();
  await next(bridge);
  assert.match(posts().at(-1) as string, /\nSend them <https:\/\/github\.com\/o\/r\/pull\/8\|the build check>\.\n/);
  await next(bridge, "hello");
  await bridge.idle();
  await next(bridge);
  assert.equal(posts().at(-1), answered("hello", "It is in <https://github.com/o/r/pull/7|the bridge fix>. Run git push <branch>."));
});

// The captain's ask: a card of the first mate's own goes out without saying it is from the first mate.
test("a card of the first mate's own posts only what it needs, with no sender before it", async () => {
  // `from` as the app's command names the first mate on its own cards.
  const mate = board({ ...decision.list, from: "your first mate" });
  const { bridge, posts } = rig(mate.axi);
  await bridge.syncCards();
  assert.equal(posts()[0]?.split("\n")[0], "Merge the Slack bridge fix? It is ready.");
});

// The captain's ask: never many messages at once, and no line for a card that already closed.
test("cards come one per reply, and a card that closed while it waited is never posted", async () => {
  const second = { id: "c2", kind: "note", title: "Tests passed.", from: "DOTF-14" };
  const third = { id: "c3", kind: "note", title: "Rebuild finished.", from: "DOTF-16" };
  const mate = board(decision.list, second, third);
  const { bridge, posts } = rig(mate.axi);
  await bridge.syncCards();
  assert.deepEqual(posts(), [
    "*DOTF-13*: Merge the Slack bridge fix? It is ready.\n\n1. Merge (recommended)\n2. Not yet\n\n_Reply in this thread with a number to choose or with words for the card, or k for the next message (2 waiting)._",
  ]);
  // The card watch sees c2 close and takes its line out of the queue before the captain asks for it.
  mate.cards = [decision.list, third];
  await bridge.syncCards();
  await bridge.handleEvent({ ...dm, text: "Okay", ts: "101.1" }, "T1");
  await bridge.idle();
  assert.deepEqual(posts().slice(1), ["*DOTF-16*: Rebuild finished.\n\n_Reply in this thread with words for the card._"]);
  assert.deepEqual(mate.said, []);
  assert.equal(bridge.state.cards.c2, undefined);
});

test("replying with a number or a label in a decision's thread presses that choice", async () => {
  const mate = board(decision.list);
  const { bridge, calls } = rig(mate.axi);
  await bridge.syncCards();
  const ts = bridge.state.cards.c1.ts;
  await bridge.handleEvent({ ...dm, ts: slackTs(1), thread_ts: ts, text: "2" }, "T1");
  assert.deepEqual(mate.asked.at(-1), ["card", "act", "c1", "wait"]);
  assert.equal(calls.at(-1)?.body.text, "Chose: Not yet");
  assert.equal(calls.at(-1)?.body.thread_ts, ts);
  await bridge.handleEvent({ ...dm, ts: slackTs(1), thread_ts: ts, text: "Merge" }, "T1");
  assert.deepEqual(mate.asked.at(-1), ["card", "act", "c1", "merge"]);
});

// The captain's ask, one sentence per reply: a choice is a reply, so the next line is its one answer.
test("a choice made while lines wait is confirmed on the card's own line, and the next line follows", async () => {
  const mate = board(decision.list, note);
  const { bridge, calls, posts } = rig(mate.axi);
  await bridge.syncCards();
  const ts = bridge.state.cards.c1.ts;
  await bridge.handleEvent({ ...dm, ts: slackTs(1), thread_ts: ts, text: "1" }, "T1");
  await bridge.idle();
  assert.ok(mate.asked.some((a) => a.join(" ") === "card act c1 merge"));
  const edit = calls.find((c) => c.method === "chat.update");
  assert.equal(edit?.body.ts, ts);
  assert.equal(edit?.body.text, "*DOTF-13*: Merge the Slack bridge fix? It is ready.\n\n1. Merge (recommended)\n2. Not yet\n_Chose: Merge_");
  assert.equal(posts()[1]?.split("\n")[0], "*DOTF-13*: Hello world was sent.");
  assert.equal(posts().length, 2);
});

// The captain's report of an action from Slack that got stuck: an Allow on a secret waits for the Mac's own
// confirmation. The card's choices are the app's: `allow-once:`, `deny:` and `allow-always:` with an id.
test("a secret's allow choices say they are confirmed on the Mac, on the card and again after the press", async () => {
  const mate = board({ id: "s1", kind: "decision", title: "Give the deploy key secret to “Publish the site”?", from: "DOTF-13" });
  mate.actions.s1 = [
    { id: "allow-once:828d5e9e-7659-4618-bc54-24510bd15da9", label: "Allow once" },
    { id: "deny:13bb6ae6-3d30-4055-864c-0a3dd8c8cbe4", label: "Don't allow" },
    { id: "allow-always:d0fcc18a-7da7-495b-bc72-466d21dbf67a", label: "Always allow this" },
  ];
  const { bridge, calls, posts } = rig(mate.axi);
  await bridge.syncCards();
  assert.equal(
    posts()[0]?.split("\n\n")[1],
    "1. Allow once (confirm on your Mac)\n2. Don't allow\n3. Always allow this (confirm on your Mac)",
  );
  const ts = bridge.state.cards.s1.ts;
  await bridge.handleEvent({ ...dm, ts: slackTs(1), thread_ts: ts, text: "Allow once" }, "T1");
  assert.deepEqual(mate.asked.at(-1), ["card", "act", "s1", "allow-once:828d5e9e-7659-4618-bc54-24510bd15da9"]);
  assert.equal(calls.at(-1)?.body.text, "Chose: Allow once. Now confirm it on your Mac with Touch ID or your password.");
  await bridge.handleEvent({ ...dm, ts: slackTs(0.5), thread_ts: ts, text: "2" }, "T1");
  assert.equal(calls.at(-1)?.body.text, "Chose: Don't allow");
});

// The captain's ask (SCR-205): next gets back at once, with no AI and no wait. Nothing waiting is an answer too.
test("next with nothing waiting says so at once and never reaches the first mate", async () => {
  const mate = board();
  const { bridge, posts } = rig(mate.axi);
  await next(bridge);
  await next(bridge, "ok");
  await next(bridge, "\u{1F44D}");
  assert.deepEqual(posts(), ["Nothing waiting.", "Nothing waiting.", "Nothing waiting."]);
  assert.deepEqual(mate.asked, []);
});

test("next brings a queued card from memory: one Slack post and no command call", async () => {
  const mate = board(note, decision.list);
  const { bridge, calls } = rig(mate.axi);
  await bridge.handleEvent(dm, "T1");
  await bridge.idle();
  await bridge.syncCards();
  await next(bridge);
  const asked = mate.asked.length;
  const before = calls.length;
  await next(bridge);
  assert.equal(mate.asked.length, asked);
  assert.deepEqual(calls.slice(before).map((c) => c.method), ["chat.postMessage"]);
  assert.match(calls.at(-1)?.body.text, /^\*DOTF-13\*: Merge the Slack bridge fix\?/);
});

// The captain's pick (SCR-205): answers to them first, then decisions, then updates, the oldest first within each.
test("next brings answers, then decisions, then updates, whatever order they were queued in", async () => {
  const later = { id: "n2", kind: "note", title: "Rebuild finished.", from: "DOTF-16" };
  const mate = board(note, later, decision.list);
  const { bridge, posts } = rig(mate.axi);
  await bridge.handleEvent(dm, "T1");
  await bridge.idle();
  await bridge.syncCards();
  assert.deepEqual(posts(), ["Sent."]);
  for (let i = 0; i < 4; i++) await next(bridge);
  assert.deepEqual(posts().slice(1).map((text) => text.split("\n")[0]), [
    '_Your first mate\'s answer to "hello":_',
    "*DOTF-13*: Merge the Slack bridge fix? It is ready.",
    "*DOTF-13*: Hello world was sent.",
    "*DOTF-16*: Rebuild finished.",
  ]);
});

// The captain's ask (SCR-205): never wait for the slow part. A card refresh reads every open card.
test("next is answered while a card refresh is still reading the cards", async () => {
  const mate = board(decision.list, note);
  let hold: Promise<void> | undefined;
  const { bridge, posts } = rig(async (args) => {
    if (hold && args[1] === "list") await hold;
    return mate.axi(args);
  });
  await bridge.syncCards();
  assert.equal(posts().length, 1);
  let release = () => {};
  hold = new Promise<void>((r) => (release = r));
  const refresh = bridge.syncCards();
  await next(bridge);
  assert.match(posts()[1] as string, /^\*DOTF-13\*: Hello world was sent\./);
  release();
  await refresh;
});

test("a card that closed after it was queued is never served", async () => {
  const mate = board(decision.list, note);
  const { bridge, posts } = rig(mate.axi);
  await bridge.syncCards();
  mate.cards = [decision.list];
  await bridge.syncCards();
  await next(bridge);
  assert.deepEqual(posts().slice(1), ["Nothing waiting."]);
  assert.equal(bridge.state.cards.n1, undefined);
});

// SCR-205: a go-ahead in a card's thread brings the next line; it is never a reply to the card.
test("ok in a card's thread brings the next line and is not sent to the card", async () => {
  const mate = board(decision.list, note);
  const { bridge, posts } = rig(mate.axi);
  await bridge.syncCards();
  await bridge.handleEvent({ ...dm, ts: slackTs(1), thread_ts: bridge.state.cards.c1.ts, text: "ok" }, "T1");
  assert.equal(posts().at(-1)?.split("\n")[0], "*DOTF-13*: Hello world was sent.");
  assert.deepEqual(mate.asked.filter((a) => a[1] === "reply" || a[0] === "say"), []);
});

// Saved before lines were rendered: held cards and thread lines were bare references, held answers bare text.
test("a queue saved by the earlier bridge is read back as ready lines, and a bare card is rendered again", async () => {
  const mate = board(note);
  const stateFile = join(dir(), "state.json");
  writeFileSync(stateFile, JSON.stringify({
    cards: { n1: { ts: "50.1", hash: "*DOTF-13*: Hello world was sent.", threadLines: 0 } }, channel: "D1", heard: slackTs(5), floor: slackTs(5),
    outbox: [{ text: "Held sentence." }, { card: "n1", line: "from the author" }, { card: "gone" }],
  }));
  const { bridge, posts, calls } = rig(mate.axi, { stateFile });
  await next(bridge);
  await next(bridge);
  assert.deepEqual(posts(), [
    "Held sentence.\n\n_Reply with words for your first mate, or k for the next message (1 waiting)._",
    "*DOTF-13*: Hello world was sent.\nfrom the author\n\n_Reply in this thread with words for the card._",
  ]);
  assert.equal(calls.at(-1)?.body.thread_ts, "50.1");
});

test("words that name no choice are sent to the card as a reply, with a hint to decide by number", async () => {
  const mate = board(decision.list);
  const { bridge, calls } = rig(mate.axi);
  await bridge.syncCards();
  await bridge.handleEvent({ ...dm, ts: "101.1", thread_ts: bridge.state.cards.c1.ts, text: "why so late?" }, "T1");
  assert.deepEqual(mate.asked.at(-1), ["card", "reply", "c1", "--", "why so late?"]);
  assert.match(calls.at(-1)?.body.text, /number or a label/);
});

// The captain's ask: a card author's thread line reached Slack alone, saying only that a question was passed on,
// with nothing to say which card or what to do. It now says which card and who wrote it, then what to reply.
test("a note has no choices, and its author's later thread lines wait for the captain's reply, then come in its thread with the card named", async () => {
  const mate = board(note);
  mate.threads.n1 = [{ who: "captain", text: "mine" }, { who: "crewmate", text: "said before the card reached Slack" }];
  const { bridge, posts, calls } = rig(mate.axi);
  await bridge.syncCards();
  const ts = bridge.state.cards.n1.ts;
  assert.deepEqual(posts(), ["*DOTF-13*: Hello world was sent.\n\n_Reply in this thread with words for the card._"]);
  mate.threads.n1 = [...mate.threads.n1, { who: "crewmate", text: "Passing your question to the first mate, who answers in the direct message." }];
  await bridge.syncCards();
  assert.equal(posts().length, 1);
  await bridge.handleEvent({ ...dm, ts: "101.1", text: "ok" }, "T1");
  assert.deepEqual(calls.filter((c) => c.body.thread_ts === ts).map((c) => c.body.text), [
    "*DOTF-13*: Hello world was sent.\n_From the crewmate:_\nPassing your question to the first mate, who answers in the direct message.\n\n_Reply in this thread with words for the card._",
  ]);
  await bridge.handleEvent({ ...dm, ts: slackTs(0.5), thread_ts: ts, text: "1" }, "T1");
  assert.deepEqual(mate.asked.at(-1), ["card", "reply", "n1", "--", "1"]);
});

// The cause of the unanswered evening, for a card's thread: Slack keeps thread replies apart from the direct message's history.
test("words typed in a card's thread while the connection was down reach the card afterwards", async () => {
  const mate = board(note);
  const { bridge, slack } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, ts: slackTs(600) }, "T1");
  await bridge.idle();
  await bridge.syncCards();
  // The answer to the first message comes first, then the card.
  await bridge.handleEvent({ ...dm, text: "ok", ts: slackTs(500) }, "T1");
  await next(bridge);
  await bridge.idle();
  const ts = bridge.state.cards.n1.ts;
  slack.threads[ts] = [
    { type: "message", bot_id: "B1", text: "*DOTF-13*: Hello world was sent.", ts },
    { type: "message", user: "U1", team: "T1", text: "thanks, noted", ts: slackTs(200), thread_ts: ts },
  ];
  await bridge.sweep();
  await bridge.idle();
  assert.deepEqual(mate.asked.filter((a) => a[1] === "reply"), [["card", "reply", "n1", "--", "thanks, noted"]]);
});

// The goal: every message gets the first mate's answer. One card thread that Slack refuses to read
// must not stop the read-back of everything else.
test("a card thread Slack cannot read does not stop the read-back of the direct message", async () => {
  const mate = board(note);
  const { bridge, posts, slack } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, ts: slackTs(600) }, "T1");
  await bridge.idle();
  await bridge.syncCards();
  await bridge.handleEvent({ ...dm, text: "ok", ts: slackTs(500) }, "T1");
  await next(bridge);
  slack.unreadable.add(bridge.state.cards.n1.ts);
  slack.history = [{ type: "message", user: "U1", team: "T1", text: "sent while down", ts: slackTs(200) }];
  await bridge.sweep();
  await bridge.idle();
  assert.deepEqual(mate.said, ["hello", "sent while down"]);
  await next(bridge);
  assert.equal(posts().at(-1), answered("sent while down", "On it."));
});

test("long words are split into blocks of at most 3,000 characters and cut past the cap", () => {
  const long = ("line of words\n").repeat(1000);
  const blocks = blocksOf(long);
  assert.ok(blocks.length > 1 && blocks.length <= 50);
  assert.ok(blocks.every((b) => b.length <= 3000));
  assert.match(blocks.at(-1) as string, /The rest is on your Mac/);
  const longTitle = "word ".repeat(100);
  assert.ok(cardText({ title: longTitle, from: "DOTF-1" }).length <= 175);
});

test("tokens never reach a log", () => {
  assert.equal(redact("auth xoxb-123-abc and xapp-1-A0-zz ok"), "auth [redacted] and [redacted] ok");
});

test("the command wrapper passes words as arguments and asks for JSON", async () => {
  const d = dir();
  const log = join(d, "calls.log");
  const script = join(d, "infinitary-axi");
  writeFileSync(script, `#!/bin/sh\nfor a in "$@"; do printf '[%s]' "$a" >> '${log}'; done; echo >> '${log}'\necho '{"reply":"hi"}'\n`);
  chmodSync(script, 0o755);
  const out = await axiOf(script)(["say", "--", "- a b; $(touch x)"]);
  assert.deepEqual(out, { reply: "hi" });
  await axiOf(script)(["card", "list"]);
  // The app's command reads nothing after `--` as a flag, so `--json` must come before it.
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["[say][--json][--][- a b; $(touch x)]", "[card][list][--json]"]);
});

/** Stands in for the WebSocket and `apps.connections.open` while `run` drives a socket loop. */
async function withSockets(run: (sockets: FakeSocket[]) => Promise<void>) {
  const sockets: FakeSocket[] = [];
  const realWs = globalThis.WebSocket;
  const realFetch = globalThis.fetch;
  (globalThis as any).WebSocket = class extends FakeSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  };
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, url: "wss://stand-in" }))) as typeof fetch;
  try {
    await run(sockets);
  } finally {
    (globalThis as any).WebSocket = realWs;
    globalThis.fetch = realFetch;
  }
}

class FakeSocket {
  sent: string[] = [];
  closed = false;
  onmessage: ((m: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: "hello" }) }), 1);
  }
  send(s: string) { this.sent.push(s); }
  close() { this.closed = true; this.onclose?.(); }
}

test("a dropped connection reconnects, events are acknowledged, and a refresh opens the next socket first", async () => {
  await withSockets(async (sockets) => {
    const events: unknown[] = [];
    const log: string[] = [];
    let stop = false;
    const loop = socketLoop({ appToken: "xapp-x", base: "http://stand-in", onEvent: (e) => events.push(e), log: (line) => log.push(line), stopped: () => stop });
    try {
      await until(() => log.includes("connected to Slack"));
      sockets[0].onmessage?.({ data: JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { event: { text: "x" } } }) });
      assert.deepEqual(sockets[0].sent, [JSON.stringify({ envelope_id: "e1" })]);
      assert.equal(events.length, 1);
      sockets[0].onmessage?.({ data: JSON.stringify({ type: "disconnect", reason: "refresh_requested" }) });
      await until(() => log.includes("connection refreshed"));
      assert.equal(sockets.length, 2);
      assert.equal(sockets[0].closed, true);
      sockets[1].close();
      await until(() => sockets.length === 3);
    } finally {
      stop = true;
      await loop;
    }
  });
});

// The cause of the unanswered evening: after a sleep the old connection is dead, and nothing read back what it missed.
test("after the computer sleeps the connection is replaced at once, and each new connection asks for what was missed", async () => {
  await withSockets(async (sockets) => {
    let clock = 1_000_000;
    let connects = 0;
    let stop = false;
    const loop = socketLoop({
      appToken: "xapp-x", base: "http://stand-in", onEvent: () => {}, onConnect: () => connects++,
      log: () => {}, stopped: () => stop, now: () => clock,
    });
    try {
      await until(() => connects === 1);
      // Half an hour passes between two looks of the loop, as it does across a sleep.
      clock += 30 * 60 * 1000;
      await until(() => connects === 2);
      assert.equal(sockets[0].closed, true);
      assert.equal(sockets.length, 2);
    } finally {
      stop = true;
      await loop;
    }
  });
});

test("started through a symlink in a folder with a space, the program runs instead of exiting silently", () => {
  const d = dir();
  const spaced = join(d, "with space");
  mkdirSync(spaced);
  symlinkSync(join(import.meta.dirname, "../home/slack-bridge"), join(spaced, "link"));
  const r = spawnSync(process.execPath, [join(spaced, "link/bridge.ts")], {
    env: { ...process.env, SLACK_BRIDGE_HOME: join(d, "none") },
    encoding: "utf8",
  });
  assert.equal(r.status, 78);
  assert.match(r.stderr, /Missing .*config\.json/);
});

/**
 * A local Slack: the Web API methods the bridge calls and a Socket Mode
 * WebSocket that says hello and delivers events, as Slack's does. Like Slack,
 * it reads a thread's arguments only form-encoded: sent as JSON they are
 * ignored and the call fails with `invalid_arguments`, as the real service answered.
 */
async function standInSlack() {
  const slack = {
    posts: [] as { text: string; ts: string }[],
    /** The captain's messages Slack keeps, newest first. */
    history: [] as { type: string; user: string; team: string; text: string; ts: string }[],
    /** Each thread by its first message's time: that message, then its replies. */
    threads: {} as Record<string, { ts: string }[]>,
    socket: undefined as Socket | undefined,
    connections: 0,
    base: "",
    frame(message: object) {
      const body = Buffer.from(JSON.stringify(message));
      const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
      slack.socket?.write(Buffer.concat([head, body]));
    },
    deliver(text: string) {
      const event = { type: "message", channel_type: "im", user: "U1", team: "T1", channel: "D1", text, ts: slackTs() };
      slack.history.unshift(event);
      slack.frame({ type: "events_api", envelope_id: `e-${event.ts}`, payload: { team_id: "T1", event } });
    },
    close: () => new Promise((r) => (slack.socket?.destroy(), server.closeAllConnections(), server.close(r))),
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const method = (req.url as string).split("/").pop();
      const json = String(req.headers["content-type"]).startsWith("application/json");
      const body = !raw ? {} : json ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      let answer: object = { ok: true };
      if (method === "apps.connections.open") answer = { ok: true, url: `${slack.base.replace("http", "ws")}/socket` };
      if (method === "conversations.open") answer = { ok: true, channel: { id: "D1" } };
      if (method === "conversations.history")
        answer = { ok: true, messages: slack.history.filter((m) => Number(m.ts) > Number(body.oldest)) };
      if (method === "conversations.replies") {
        const thread = slack.threads[body.ts] ?? [];
        answer = json
          ? { ok: false, error: "invalid_arguments" }
          : { ok: true, messages: thread.filter((m, i) => i === 0 || Number(m.ts) > Number(body.oldest)) };
      }
      if (method === "chat.update") {
        const edited = slack.posts.find((post) => post.ts === body.ts);
        if (edited) edited.text = body.text;
      }
      if (method === "chat.postMessage") {
        const ts = slackTs();
        slack.posts.push({ text: body.text, ts });
        answer = { ok: true, ts };
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(answer));
    });
  });
  server.on("upgrade", (req, socket: Socket) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("error", () => {});
    slack.socket = socket;
    slack.connections++;
    slack.frame({ type: "hello" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  slack.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return slack;
}

/** A command that answers as `infinitary-axi --json` does, with one open note card, and keeps the conversation and the card's replies in files. */
function standInCommand(folder: string) {
  const rounds = join(folder, "rounds.json");
  const replies = join(folder, "replies.json");
  const script = join(folder, "command.mjs");
  writeFileSync(rounds, "[]");
  writeFileSync(replies, "[]");
  writeFileSync(script, `
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2).filter((a) => a !== "--json");
const rounds = JSON.parse(readFileSync(${JSON.stringify(rounds)}, "utf8"));
let out = {};
if (args[0] === "say") {
  const you = args.at(-1);
  rounds.unshift({ id: "ask-" + (rounds.length + 1), at: Date.now(), kind: "message", you, reply: { text: "Heard: " + you + "." }, through: "command" });
  writeFileSync(${JSON.stringify(rounds)}, JSON.stringify(rounds));
  out = { sent: "yes", to: "your first mate" };
} else if (args[1] === "inf:cards:list") out = { channel: args[1], value: [{ id: "n1", body: "<p>The greeting reached the team channel.</p>" }] };
else if (args[1] === "inf:cards:places") out = { channel: args[1], value: { places: [], rows: [] } };
else if (args[0] === "api") out = { channel: args[1], value: { rounds } };
else if (args[0] === "card" && args[1] === "list") out = { cards: [${JSON.stringify(note)}] };
else if (args[0] === "card" && args[1] === "show") out = { id: args[2], body: "The greeting reached the team channel.", actions: [] };
else if (args[0] === "card" && args[1] === "thread") out = { replies: [] };
else if (args[0] === "card" && args[1] === "reply") {
  const given = JSON.parse(readFileSync(${JSON.stringify(replies)}, "utf8"));
  writeFileSync(${JSON.stringify(replies)}, JSON.stringify([...given, [args[2], args.at(-1)]]));
} else if (args[0] === "watch") await new Promise((r) => setTimeout(r, 1000));
console.log(JSON.stringify(out));
`);
  const command = join(folder, "infinitary-axi");
  writeFileSync(command, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  chmodSync(command, 0o755);
  return {
    command,
    said: () => (JSON.parse(readFileSync(rounds, "utf8")) as { you: string }[]).map((r) => r.you).reverse(),
    replied: () => JSON.parse(readFileSync(replies, "utf8")) as string[][],
  };
}

// The goal, end to end on the program launchd runs: every message the captain sends gets the first mate's
// answer, one line each, also what was sent while the connection was down, in the direct message or in a card's thread.
test("the running program answers a direct message, and after its connection drops finds what was sent meanwhile, also in a card's thread", { timeout: 120_000 }, async (t) => {
  const slack = await standInSlack();
  const home = dir();
  const { command, said, replied } = standInCommand(home);
  writeFileSync(join(home, "config.json"), JSON.stringify(who));
  const program = spawn(process.execPath, [join(import.meta.dirname, "../home/slack-bridge/bridge.ts")], {
    env: {
      ...process.env,
      SLACK_BRIDGE_HOME: home,
      SLACK_API_BASE: slack.base,
      SLACK_BRIDGE_BOT_TOKEN: "xoxb-stand-in",
      SLACK_BRIDGE_APP_TOKEN: "xapp-stand-in",
      INFINITARY_AXI: command,
    },
  });
  let log = "";
  program.stdout.on("data", (chunk) => (log += chunk));
  program.stderr.on("data", (chunk) => (log += chunk));
  const reaches = async (what: string, done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(done(), `${what}\n${log}`);
  };
  try {
    await reaches("the program connects", () => slack.connections === 1 && /connected to Slack/.test(log));
    await reaches("the open card is posted", () => slack.posts.length === 1);
    slack.deliver("hello");
    await reaches("the Sent line turns into Answer ready", () => slack.posts[1]?.text === "Answer ready, reply k (1 waiting).");
    slack.deliver("next");
    await reaches("the first answer is posted", () => slack.posts.length === 3);
    slack.socket?.destroy();
    const card = slack.posts[0] as { text: string; ts: string };
    // Slack gives every message of a conversation its own time.
    slack.history.unshift({ type: "message", user: "U1", team: "T1", text: "sent while down", ts: slackTs(0.002) });
    slack.threads[card.ts] = [
      { type: "message", bot_id: "B1", text: card.text, ts: card.ts },
      { type: "message", user: "U1", team: "T1", text: "thanks, noted", ts: slackTs(0.001), thread_ts: card.ts },
    ] as { ts: string }[];
    await reaches("the second Sent line is posted", () => slack.posts.length === 4);
    await reaches("the thread's words reach the card", () => replied().length === 1);
    await reaches("the second answer is ready", () => slack.posts[3]?.text === "Answer ready, reply k (1 waiting).");
    slack.deliver("next");
    await reaches("the second answer is posted", () => slack.posts.length === 5);
    assert.equal(slack.connections, 2);
    assert.deepEqual(slack.posts.map((post) => post.text), [
      "*DOTF-13*: Hello world was sent.\nThe greeting reached the team channel.\n\n_Reply in this thread with words for the card._",
      "Answer ready, reply k (1 waiting).", answered("hello", "Heard: hello."),
      "Answer ready, reply k (1 waiting).", answered("sent while down", "Heard: sent while down."),
    ]);
    // The captain's ask (SCR-205): next comes back at once, with no first mate in between.
    const served = [...log.matchAll(/served next in (\d+) ms/g)].map((m) => Number(m[1]));
    assert.equal(served.length, 2);
    assert.ok(served.every((ms) => ms < 500), `served in ${served} ms`);
    assert.deepEqual(said(), ["hello", "sent while down"]);
    assert.deepEqual(replied(), [["n1", "thanks, noted"]]);
  } finally {
    program.kill("SIGKILL");
    await slack.close();
    t.diagnostic(`the program's log:\n${log}`);
  }
});

// The captain's ask (stall): Infinitary refused a card choice, and every later message waited behind it.
const refusal = "card act failed: error: This action changed or still waits for other work. Read its current card before confirming.\ncode: REFUSED\nhelp[1]: infinitary-axi card show c1";

function refusing(mate: ReturnType<typeof firstMate>, error: () => string | null) {
  const inner = mate.axi;
  return (async (a: string[]) => {
    const failure = a[0] === "card" && a[1] === "act" ? error() : null;
    if (failure) {
      mate.asked.push(a);
      throw new Error(failure);
    }
    return inner(a);
  }) as Axi;
}

test("a refused card choice is answered in its thread with the app's reason, and never pressed later", async () => {
  const mate = board(decision.list);
  let refuse: string | null = refusal;
  const { bridge, calls, posts } = rig(refusing(mate, () => refuse));
  await bridge.syncCards();
  const ts = bridge.state.cards.c1.ts;
  await bridge.handleEvent({ ...dm, ts: slackTs(1), thread_ts: ts, text: "1" }, "T1");
  await bridge.idle();
  const reply = calls.filter((c) => c.method === "chat.postMessage").at(-1)?.body;
  assert.equal(reply.text, "Infinitary did not take that choice: This action changed or still waits for other work. Read its current card before confirming. Open the card on your Mac.");
  assert.equal(reply.thread_ts, ts);
  assert.ok(!posts().some((text) => /cannot reach/.test(text)));
  refuse = null;
  for (let i = 0; i < 3; i++) await bridge.retry();
  assert.equal(mate.asked.filter((a) => a[1] === "act").length, 1);
  assert.deepEqual(bridge.state.inbox, []);
});

test("a refused card choice does not stop the next direct message from reaching the first mate", async () => {
  const mate = board(decision.list);
  const { bridge } = rig(refusing(mate, () => refusal));
  await bridge.syncCards();
  const ts = bridge.state.cards.c1.ts;
  await bridge.handleEvent({ ...dm, ts: slackTs(2), thread_ts: ts, text: "2" }, "T1");
  await bridge.handleEvent({ ...dm, ts: slackTs(1), text: "are you there?" }, "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, ["are you there?"]);
});

test("a card that cannot take a choice yet holds back only its own thread, not the direct messages", async () => {
  const mate = board(decision.list);
  const { bridge } = rig(refusing(mate, () => "card act failed: error: This choice is not ready. Wait for the card to return.\ncode: NOT_READY"));
  await bridge.syncCards();
  const ts = bridge.state.cards.c1.ts;
  await bridge.handleEvent({ ...dm, ts: slackTs(2), thread_ts: ts, text: "2" }, "T1");
  await bridge.handleEvent({ ...dm, ts: slackTs(1), text: "hello" }, "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, ["hello"]);
  assert.equal(bridge.state.inbox.length, 1);
});

const notReady = "card act failed: error: This choice is not ready. Wait for the card to return.\ncode: NOT_READY";
const pressed = (mate: ReturnType<typeof firstMate>) => mate.asked.filter((a) => a[1] === "act").length;

test("a choice that was not ready for two minutes is dropped with a line, never pressed afterwards", async () => {
  const mate = board(decision.list);
  let failure: string | null = notReady;
  const { bridge, posts } = rig(refusing(mate, () => failure));
  await bridge.syncCards();
  const ts = bridge.state.cards.c1.ts;
  await bridge.handleEvent({ ...dm, ts: slackTs(1), thread_ts: ts, text: "1" }, "T1");
  assert.equal(bridge.state.inbox.length, 1);
  bridge.state.inbox[0].ts = slackTs(600);
  failure = null;
  await bridge.retry();
  assert.equal(pressed(mate), 1);
  assert.deepEqual(bridge.state.inbox, []);
  assert.ok(posts().some((text) => /did not press that choice/.test(text)));
});

test("a choice typed for a card that has since changed is dropped with a line, never pressed", async () => {
  const mate = board(decision.list);
  let failure: string | null = notReady;
  const { bridge, posts } = rig(refusing(mate, () => failure));
  await bridge.syncCards();
  const ts = bridge.state.cards.c1.ts;
  await bridge.handleEvent({ ...dm, ts: slackTs(1), thread_ts: ts, text: "1" }, "T1");
  bridge.state.cards.c1.hash = "the card as it is now";
  failure = null;
  await bridge.retry();
  assert.equal(pressed(mate), 1);
  assert.deepEqual(bridge.state.inbox, []);
  assert.ok(posts().some((text) => /did not press that choice/.test(text)));
});

// The goal: a live stall must not repeat. A choice already stuck in the saved state when the bridge starts is
// given up on, and the direct messages held behind it go through.
test("a bridge started with an old choice stuck in its saved state drops it and passes on the held direct messages", async () => {
  const mate = board(decision.list);
  const first = rig(refusing(mate, () => notReady));
  await first.bridge.syncCards();
  const ts = first.bridge.state.cards.c1.ts;
  await first.bridge.handleEvent({ ...dm, ts: slackTs(2), thread_ts: ts, text: "2" }, "T1");
  await first.bridge.handleEvent({ ...dm, ts: slackTs(1), text: "U there?" }, "T1");
  assert.deepEqual(mate.said, ["U there?"]);
  const saved = JSON.parse(readFileSync(first.stateFile, "utf8"));
  saved.inbox = saved.inbox.map((item: any) => ({ ...item, ts: slackTs(3600) }));
  writeFileSync(first.stateFile, JSON.stringify(saved));
  const before = pressed(mate);
  const restarted = rig(mate.axi, { stateFile: first.stateFile });
  await restarted.bridge.retry();
  assert.equal(pressed(mate), before);
  assert.ok(!restarted.bridge.state.inbox.some((item) => item.card));
  assert.ok(restarted.posts().some((text) => /did not press that choice/.test(text)));
});

test("a message stuck for minutes gets one line in Slack saying what holds it", async () => {
  const mate = firstMate();
  mate.unreachable = true;
  const { bridge, posts } = rig(mate.axi);
  await bridge.handleEvent({ ...dm, ts: slackTs(600) }, "T1");
  await bridge.retry();
  await bridge.retry();
  const alarms = posts().filter((text) => /has not reached your first mate/.test(text));
  assert.equal(alarms.length, 1);
  assert.match(alarms[0], /could not reach Infinitary/);
});

// ---- the voice lane (SCR-576: Siri over the Slack bridge; short answers, decide by number with a read-back) ----

let spoke = 0;
/** What the phone shortcut posts with the bot's key: a root message in the direct message behind the voice mark. */
const voice = (text: string, extra: Record<string, unknown> = {}) => ({
  ...dm, user: "UBOT", bot_id: "B1", text: `\u{1F399} ${text}`, ts: (Date.now() / 1000 + ++spoke).toFixed(6), ...extra,
});
/** Slack calls that were replies in a thread, as [thread, text]. */
const threaded = (calls: { method: string; body: any }[]) =>
  calls.filter((c) => c.method === "chat.postMessage" && c.body.thread_ts).map((c) => [c.body.thread_ts as string, c.body.text as string]);

test("a voice message from the bot reaches the first mate as short-answer words, and its answer is posted plain in its thread, unqueued", async () => {
  const mate = firstMate(() => "**Done.** See [the plan](https://x.test/p) and `run it` \u{1F389}\n- first\n- second");
  const { bridge, calls, posts } = rig(mate.axi);
  const event = voice("what is waiting");
  await bridge.handleEvent(event, "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, ["(Spoken from the car: answer in one or two short plain sentences, a few words on what it is about and then the answer. Never ask for a click or a look at a screen: what voice cannot do waits.) what is waiting"]);
  assert.deepEqual(threaded(calls), [[event.ts, "Done. See the plan and run it. first. second."]]);
  assert.equal(calls.find((c) => c.method === "chat.postMessage")?.body.blocks, undefined);
  assert.deepEqual(posts(), ["Done. See the plan and run it. first. second."]);
  assert.deepEqual(bridge.state.outbox, []);
  assert.equal(calls.some((c) => c.method === "chat.update"), false);
});

// The captain's report: "Slack bridge and calls not working well why?". Reading 26 open cards held up their words
// and the first mate's ready answer until every card was read.
test("words and a ready answer pass while 26 open cards are still being read", { timeout: 30_000 }, async () => {
  const mate = board(...Array.from({ length: 26 }, (_, i) => ({ ...note, id: `n${i}` })));
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let reading = false;
  const { bridge, calls, shown } = rig(async (args) => {
    if (args[1] === "show") {
      reading = true;
      await held;
    }
    return mate.axi(args);
  });
  const refresh = bridge.syncCards();
  await until(() => reading);
  const spoken = voice("what is waiting");
  void bridge.handleEvent(spoken, "T1");
  void bridge.handleEvent({ ...dm, ts: slackTs() }, "T1");
  await until(() => threaded(calls).length > 0 && shown().some((line) => line.startsWith("Answer ready")));
  assert.deepEqual([...mate.said].sort(), [`${SHORT_PREFIX} what is waiting`, "hello"]);
  assert.deepEqual(threaded(calls), [[spoken.ts, "On it."]]);
  assert.equal(mate.asked.filter((a) => a[1] === "show").length, 0);
  release();
  await refresh;
  assert.equal(mate.asked.filter((a) => a[1] === "show").length, 26);
});

// The same report: Slack took an answer whose call timed out, and the captain got it twice.
test("a spoken answer Slack took although the call timed out is not posted again", { timeout: 30_000 }, async () => {
  const mate = firstMate(() => "R&D is on example.com now.");
  const { bridge, calls, slack } = rig(mate.axi);
  slack.lost = 1;
  const event = voice("where is it");
  await bridge.handleEvent(event, "T1");
  await bridge.idle();
  assert.deepEqual(threaded(calls), [[event.ts, "R&D is on example.com now."]]);
  assert.deepEqual(bridge.state.inbox, []);
});

test("a spoken answer Slack did not take is posted on the next try, also when its thread cannot be read", { timeout: 30_000 }, async () => {
  const mate = firstMate();
  const { bridge, calls, slack } = rig(mate.axi);
  const [first, second] = [voice("one"), voice("two")];
  slack.refusals = 1;
  await bridge.handleEvent(first, "T1");
  await bridge.idle();
  slack.refusals = 1;
  slack.unreadable.add(second.ts);
  await bridge.handleEvent(second, "T1");
  await bridge.idle();
  assert.deepEqual(threaded(calls), [[first.ts, "On it."], [second.ts, "On it."]]);
});

test("with whole answers picked, voice words go to the first mate with no prefix", async () => {
  const mate = firstMate();
  const { bridge } = rig(mate.axi, { voice: { short: false } });
  await bridge.handleEvent(voice("hello there"), "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, ["hello there"]);
});

test("bot messages that are not the captain's voice are ignored", async () => {
  const mate = firstMate();
  const { bridge, calls } = rig(mate.axi);
  const root = voice("hi");
  await bridge.handleEvent({ ...root, text: "no mark here" }, "T1");
  await bridge.handleEvent(voice("from another bot", { bot_id: "B2", user: "UOTHER" }), "T1");
  await bridge.handleEvent(voice("from another channel", { channel: "D9" }), "T1");
  await bridge.handleEvent(voice("in a thread", { thread_ts: "1.0" }), "T1");
  await bridge.idle();
  assert.deepEqual(mate.asked, []);
  assert.deepEqual(threaded(calls), []);
  assert.equal(isVoiceEvent({ ...root, bot_id: undefined }, "T1", who), false);
  assert.equal(isVoiceEvent({ ...root, text: "\u{1F399}" }, "T1", who), false);
});

test("an answer past 300 characters is cut at a sentence and ends with the rest in Slack, and waits whole for next", async () => {
  const long = Array.from({ length: 60 }, (_, i) => `Sentence number ${i + 1} is here.`).join(" ");
  const mate = firstMate((words) => (words.includes("another thing") ? "Short." : long));
  const { bridge, calls } = rig(mate.axi);
  const event = voice("tell me everything");
  await bridge.handleEvent(event, "T1");
  await bridge.idle();
  const [[, spoken]] = threaded(calls) as [[string, string]];
  assert.ok(spoken.length <= 300 + " The rest is in Slack.".length);
  assert.ok(spoken.endsWith("here. The rest is in Slack."));
  assert.equal(bridge.state.outbox.length, 1);
  assert.equal(bridge.state.outbox[0]?.kind, "answer");
  assert.ok(bridge.state.outbox[0]?.text.endsWith(long));
  // The driver's next question must not delete the answer the spoken one promised.
  await bridge.handleEvent(voice("and another thing"), "T1");
  await bridge.idle();
  assert.ok(bridge.state.outbox.some((line) => line.kind === "answer" && line.text.endsWith(long)));
});

test("spoken words carry no markdown, links, code, emoji or mentions", () => {
  assert.equal(
    speakable("*Heads up* <@U1> and <https://a.test/x|a link> now\n```\ncode\n```\n1. first step\n# Title\n:tada: snake_case ok"),
    "Heads up and now. first step. Title. snake_case ok.",
  );
  assert.equal(speakable('Send them <a href="https://a.test/x">the <b>build</b> check</a>.'), "Send them the build check.");
  assert.deepEqual(spokenOf(""), { text: "Okay.", cut: false });
});

test("a voice message delivered twice is passed on once", async () => {
  const mate = firstMate();
  const { bridge } = rig(mate.axi);
  const event = voice("only once");
  await bridge.handleEvent(event, "T1");
  await bridge.handleEvent(event, "T1");
  await bridge.idle();
  assert.equal(mate.said.length, 1);
});

test("bye ends in the thread without calling the first mate", async () => {
  const mate = firstMate();
  const { bridge, calls } = rig(mate.axi);
  const event = voice("Bye.");
  await bridge.handleEvent(event, "T1");
  await bridge.idle();
  assert.deepEqual(mate.asked, []);
  assert.deepEqual(threaded(calls), [[event.ts, "Goodbye."]]);
});

const voiceCard = (mate: ReturnType<typeof firstMate>, id = "c1", actions = [
  { id: "approve", label: "Approve and build", recommended: true },
  { id: "wait", label: "Wait" },
]) => {
  mate.cards.push({ id, kind: "decision", title: "Build the voice line?", from: "your first mate" });
  mate.actions[id] = actions;
};

test("next reads the top line aloud in the thread with how to decide, and says when nothing waits", async () => {
  const mate = firstMate();
  const { bridge, calls } = rig(mate.axi);
  const none = voice("next");
  await bridge.handleEvent(none, "T1");
  assert.deepEqual(threaded(calls), [[none.ts, "Nothing waiting."]]);
  voiceCard(mate);
  bridge.state.waiting = true;
  await bridge.syncCards();
  const ask = voice("Next.");
  await bridge.handleEvent(ask, "T1");
  assert.deepEqual(threaded(calls).at(-1), [ask.ts, "Build the voice line? Say one for Approve and build, which I recommend, two for Wait."]);
  assert.deepEqual(mate.said, []);
});

test("a number only reads the choice back; only yes within two minutes presses it, once", async () => {
  const mate = firstMate();
  const { bridge, calls } = rig(mate.axi);
  voiceCard(mate);
  bridge.state.waiting = true;
  await bridge.syncCards();
  await bridge.handleEvent(voice("next"), "T1");
  const pick = voice("one");
  await bridge.handleEvent(pick, "T1");
  assert.deepEqual(threaded(calls).at(-1), [pick.ts, "Choose one, Approve and build, on Build the voice line? Say yes."]);
  assert.equal(pressed(mate), 0);
  const yes = voice("Yes");
  await bridge.handleEvent(yes, "T1");
  await bridge.idle();
  assert.deepEqual(mate.asked.filter((a) => a[1] === "act"), [["card", "act", "c1", "approve"]]);
  assert.deepEqual(threaded(calls).at(-1), [yes.ts, "Done. Chose Approve and build."]);
  await bridge.handleEvent(voice("yes"), "T1");
  await bridge.idle();
  assert.equal(pressed(mate), 1);
});

test("anything but yes after the read-back cancels it, and a late yes presses nothing", async () => {
  const mate = firstMate();
  const { bridge, calls } = rig(mate.axi);
  voiceCard(mate);
  bridge.state.waiting = true;
  await bridge.syncCards();
  await bridge.handleEvent(voice("next"), "T1");
  await bridge.handleEvent(voice("1"), "T1");
  const no = voice("no");
  await bridge.handleEvent(no, "T1");
  assert.deepEqual(threaded(calls).at(-1), [no.ts, "Cancelled."]);
  await bridge.handleEvent(voice("yes"), "T1");
  await bridge.idle();
  assert.equal(pressed(mate), 0);
  assert.deepEqual(mate.said, [`${SHORT_PREFIX} yes`]);
  await bridge.handleEvent(voice("2"), "T1");
  (bridge.state.voice as any).pending.at -= 2 * 60 * 1000 + 1;
  const late = voice("yes");
  await bridge.handleEvent(late, "T1");
  assert.match(threaded(calls).at(-1)?.[1] ?? "", /^That took too long/);
  assert.equal(pressed(mate), 0);
});

test("a card that changed or closed after the read-back is never pressed", async () => {
  const mate = firstMate();
  const { bridge, calls } = rig(mate.axi);
  voiceCard(mate);
  bridge.state.waiting = true;
  await bridge.syncCards();
  await bridge.handleEvent(voice("next"), "T1");
  await bridge.handleEvent(voice("1"), "T1");
  mate.cards[0]!.title = "A different question?";
  bridge.state.waiting = true;
  await bridge.syncCards();
  await bridge.handleEvent(voice("yes"), "T1");
  assert.match(threaded(calls).at(-1)?.[1] ?? "", /^That card changed/);
  assert.equal(pressed(mate), 0);
  mate.cards[0]!.title = "Build the voice line?";
  await bridge.syncCards();
  await bridge.handleEvent(voice("1"), "T1");
  mate.cards.length = 0;
  await bridge.syncCards();
  await bridge.handleEvent(voice("yes"), "T1");
  assert.equal(threaded(calls).at(-1)?.[1], "That card is closed.");
  assert.equal(pressed(mate), 0);
});

test("a secret's allow choice is never decided by voice, and with deciding off no number presses", async () => {
  const mate = firstMate();
  const { bridge, calls } = rig(mate.axi);
  voiceCard(mate, "s1", [{ id: "allow-once:1", label: "Allow once" }, { id: "deny", label: "Deny" }]);
  bridge.state.waiting = true;
  await bridge.syncCards();
  const next1 = voice("next");
  await bridge.handleEvent(next1, "T1");
  assert.equal(threaded(calls).at(-1)?.[1], '"Build the voice line" waits for later, voice cannot finish it. Nothing else waiting.');
  await bridge.handleEvent(voice("1"), "T1");
  await bridge.handleEvent(voice("yes"), "T1");
  assert.equal(pressed(mate), 0);

  const off = firstMate();
  const second = rig(off.axi, { voice: { decide: false } });
  voiceCard(off);
  second.bridge.state.waiting = true;
  await second.bridge.syncCards();
  await second.bridge.handleEvent(voice("next"), "T1");
  await second.bridge.handleEvent(voice("1"), "T1");
  assert.equal(threaded(second.calls).at(-1)?.[1], "It waits for later. Say next for another one.");
  await second.bridge.handleEvent(voice("yes"), "T1");
  await second.bridge.idle();
  assert.equal(pressed(off), 0);
});

test("a voice message sent while the connection was down is found by the sweep and answered once", async () => {
  const mate = firstMate();
  const { bridge, slack, calls } = rig(mate.axi, {});
  const event = voice("while you were away", { ts: slackTs(5) });
  slack.history = [{ ...event, channel: undefined, channel_type: undefined, type: undefined }, { ...voice("someone else", { bot_id: "B2", user: "UOTHER", ts: slackTs(4) }) }];
  bridge.state.heard = bridge.state.floor = slackTs(600);
  await bridge.sweep();
  await bridge.idle();
  await bridge.sweep();
  await bridge.idle();
  assert.deepEqual(mate.said, [`${SHORT_PREFIX} while you were away`]);
  assert.deepEqual(threaded(calls).map(([thread]) => thread), [event.ts]);
});

test("the bridge never posts a line that begins with the voice mark", async () => {
  const mate = firstMate();
  const { bridge, posts } = rig(mate.axi);
  mate.cards.push({ id: "n1", kind: "note", title: "\u{1F399} do something", from: "your first mate" });
  bridge.state.waiting = true;
  await bridge.syncCards();
  await next(bridge);
  assert.ok(posts().length > 0);
  assert.ok(posts().every((text) => !text.startsWith("\u{1F399}")));
});

test("a voice message stuck for minutes gets its alarm in its own thread, quoting its words and not the spoken prefix", async () => {
  const mate = firstMate();
  mate.unreachable = true;
  const { bridge, calls } = rig(mate.axi);
  const event = voice("what is waiting", { ts: slackTs(600) });
  await bridge.handleEvent(event, "T1");
  await bridge.retry();
  await bridge.retry();
  const alarms = threaded(calls).filter(([, text]) => /has not reached your first mate/.test(text));
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0]?.[0], event.ts);
  assert.match(alarms[0]?.[1] ?? "", /^Your message "what is waiting" has not reached/);
});

// ---- quick first words (the captain's ask, DOTF-72: "for slack calls, use sonnet, i want fast responses") ----

/** A stand-in Sonnet: answers each question with the given line and keeps the facts it was handed. */
function sonnet(answer: (asked: string) => string | Promise<string>) {
  const facts: string[] = [];
  const quick: Quick = async (coming) => {
    const text = await coming;
    facts.push(text);
    return answer(/THE CAPTAIN JUST SAID: (.*)$/.exec(text)?.[1] ?? "");
  };
  return { quick, facts };
}
/** A decision that was read aloud and a choice named, so the next word is the read-back's answer. */
async function readBack(bridge: Bridge, mate: ReturnType<typeof firstMate>) {
  voiceCard(mate);
  bridge.state.waiting = true;
  await bridge.syncCards();
  await bridge.handleEvent(voice("next"), "T1");
  await bridge.handleEvent(voice("one"), "T1");
}

test("a spoken ask Sonnet takes for next reads the top waiting line aloud with the computer held awake, and never reaches the first mate", async () => {
  const mate = firstMate();
  const awake: boolean[] = [];
  const { bridge, calls } = rig(mate.axi, { ...sonnet(() => "NEXT"), awake: (owed: boolean) => awake.push(owed) });
  voiceCard(mate);
  bridge.state.waiting = true;
  await bridge.syncCards();
  const ask = voice("give me the decisions one by one");
  await bridge.handleEvent(ask, "T1");
  await bridge.idle();
  assert.deepEqual(threaded(calls), [[ask.ts, "Build the voice line? Say one for Approve and build, which I recommend, two for Wait."]]);
  assert.deepEqual(mate.said, []);
  assert.deepEqual(bridge.state.inbox, []);
  assert.deepEqual(awake, [true, false]);
});

test("a question the facts answer is spoken once in its thread, from the queue, open cards, crew and last turns", async () => {
  const mate = firstMate();
  const { quick, facts } = sonnet((asked) => (asked === "what is running" ? "SAY: About the crew: *one* task runs." : "SAY: About the crew: still one."));
  const { bridge, calls } = rig(async (args) => {
    if (args[0] === "task") return { tasks: [{ key: "DOTF-9", title: "Fix the lamp", lane: "working", activity: "running" }], count: "1 of 1" };
    return mate.axi(args);
  }, { quick });
  mate.cards.push({ id: "sent", kind: "note", title: "The sent card", from: "your first mate" });
  await bridge.syncCards();
  mate.cards.push({ id: "held", kind: "note", title: "The waiting card", from: "your first mate" });
  await bridge.syncCards();
  const [first, second] = [voice("what is running"), voice("and now")];
  await bridge.handleEvent(first, "T1");
  await bridge.handleEvent(second, "T1");
  await bridge.idle();
  assert.deepEqual(threaded(calls), [[first.ts, "About the crew: one task runs."], [second.ts, "About the crew: still one."]]);
  assert.deepEqual(mate.said, []);
  assert.deepEqual(bridge.state.inbox, []);
  assert.match(facts[1] ?? "", /THE QUEUE \(1 waiting[^]*The waiting card[^]*STILL OPEN[^]*The sent card[^]*DOTF-9 Fix the lamp: working, running[^]*Captain: what is running\nYou: About the crew: one task runs\./);
});

test("passed words are spoken about at once and reach the first mate, and every unread answer waits first for next", async () => {
  const mate = firstMate((words) => (words.includes("typed") ? "Typed answer." : `Answer to ${words.at(-1)}.`));
  const { bridge, calls, posts } = rig(mate.axi, sonnet((asked) => `PASS: I heard ${asked}. I am passing it to the first mate.`));
  mate.cards.push({ id: "n1", kind: "note", title: "An older note", from: "your first mate" });
  bridge.state.waiting = true;
  await bridge.syncCards();
  const [one, two] = [voice("merge pull request 1"), voice("merge pull request 2")];
  await bridge.handleEvent(one, "T1");
  await bridge.idle();
  await bridge.handleEvent(two, "T1");
  await bridge.idle();
  await bridge.handleEvent({ ...dm, text: "typed words", ts: slackTs(-100) }, "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, [`${SHORT_PREFIX} merge pull request 1`, `${SHORT_PREFIX} merge pull request 2`, "typed words"]);
  assert.deepEqual(threaded(calls), [1, 2].map((n) => [
    n === 1 ? one.ts : two.ts,
    `I heard merge pull request ${n}. I am passing it to the first mate. Say next for the answer.`,
  ]));
  for (const n of [1, 2]) {
    const ask = voice("next");
    await bridge.handleEvent(ask, "T1");
    assert.ok(posts().some((text) => text.startsWith(answered(`merge pull request ${n}`, `Answer to ${n}.`).split("\n\n")[0] as string)));
    assert.match(threaded(calls).at(-1)?.[1] ?? "", new RegExp(`Answer to ${n}\\.`));
  }
});

test("with Sonnet failing, slow or answering in another form, spoken words go to the first mate as before", { timeout: 30_000 }, async () => {
  const answers: Record<string, () => string | Promise<string>> = {
    "it fails": () => Promise.reject(new Error("signed out")),
    "it is slow": () => new Promise<string>(() => {}),
    "it chats": () => "Sure, here is what waits.",
    "it says two lines": () => "SAY: One.\nTwo.",
    "it says nothing": () => "SAY: ",
    "it asks back": () => "SAY: About the lamp. Shall I fix it?",
  };
  const mate = firstMate();
  const { bridge, calls } = rig(mate.axi, { ...sonnet((asked) => (answers[asked] as () => string)()), quickMs: 50 });
  const events = Object.keys(answers).map((words) => voice(words));
  const began = performance.now();
  for (const event of events) await bridge.handleEvent(event, "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, Object.keys(answers).map((words) => `${SHORT_PREFIX} ${words}`));
  assert.deepEqual(threaded(calls), events.map((event) => [event.ts, "On it."]));
  assert.ok(performance.now() - began < 10_000, "the slow one was given up on at its limit");
});

test("an order reaches the first mate whatever Sonnet makes of it", async () => {
  const orders = ["Merge the invoice pull request", "yes approve the invoice one", "Allow 50 more", "the preview is fine, send it to Gal", "ok can you start the build", "tell Gal it is ready"];
  for (const wrong of ["NEXT", "SAY: About the invoice: it is merged."]) {
    const mate = firstMate();
    const { bridge, calls } = rig(mate.axi, sonnet(() => wrong));
    bridge.state.outbox.push({ kind: "update", text: "An update" });
    for (const order of orders) await bridge.handleEvent(voice(order), "T1");
    await bridge.idle();
    assert.deepEqual(mate.said, orders.map((order) => `${SHORT_PREFIX} ${order}`));
    assert.deepEqual(threaded(calls).map(([, text]) => text), orders.map(() => "On it."));
  }
  const questions = ["what is waiting to merge", "tell me the open decisions", "let's start with the updates", "update me on the bridge"];
  assert.deepEqual(questions.filter(isOrder), []);
});

test("a bare no or number with no read-back pending goes to the first mate, and Sonnet never sees it", async () => {
  const mate = firstMate();
  const { quick, facts } = sonnet(() => "SAY: About that: done.");
  const { bridge } = rig(mate.axi, { quick });
  for (const word of ["no", "cancel", "two"]) await bridge.handleEvent(voice(word), "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, ["no", "cancel", "two"].map((word) => `${SHORT_PREFIX} ${word}`));
  assert.deepEqual(facts, []);
});

// The captain's report on the day's calls: a yes to sending a message did nothing, and nothing said so.
test("a bare yes with no read-back pending is told it was passed on with nothing sent yet, and reaches the first mate, never Sonnet", async () => {
  const mate = firstMate();
  const { quick, facts } = sonnet(() => "SAY: About that: done.");
  const { bridge, calls } = rig(mate.axi, { quick });
  const [yes, more] = [voice("Yes."), voice("yes please send it")];
  await bridge.handleEvent(yes, "T1");
  await bridge.handleEvent(more, "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, [`${SHORT_PREFIX} Yes.`, `${SHORT_PREFIX} yes please send it`]);
  assert.deepEqual(facts, []);
  assert.equal(pressed(mate), 0);
  assert.deepEqual(threaded(calls).map(([thread]) => thread), [yes.ts, more.ts]);
  for (const [, text] of threaded(calls)) assert.equal(text, "I passed your yes to the first mate. Nothing is sent or pressed yet. Say next for the answer.");
  assert.equal(bridge.state.outbox.length, 2);
});

// The same report: asking for the next decision gave the same one again.
test("asking for the next one again and again never repeats one, nor a long answer whose start was already read", async () => {
  const long = Array.from({ length: 60 }, (_, i) => `Sentence number ${i + 1} is here.`).join(" ");
  const mate = firstMate(() => long);
  const { bridge, calls, posts } = rig(mate.axi, sonnet((asked) => (asked === "explain it" ? "no form" : "NEXT")));
  for (const id of ["a", "b"]) mate.cards.push({ id, kind: "note", title: `Card ${id}`, from: "your first mate" });
  bridge.state.waiting = true;
  await bridge.syncCards();
  await bridge.handleEvent(voice("explain it"), "T1");
  await bridge.idle();
  for (const ask of ["give me the next season one by one", "give me a precision one by one", "next"]) {
    await bridge.handleEvent(voice(ask), "T1");
    await bridge.syncCards();
  }
  await bridge.idle();
  assert.deepEqual(threaded(calls).slice(1).map(([, text]) => text), [
    "The rest of a long answer you heard is in Slack now. Card a. 1 more waiting.", "Card b.", "Nothing waiting.",
  ]);
  assert.ok(posts().some((text) => text.includes(long)));
});

// The captain, after a drive: "I tried to make things done and he told me you need to click and it failed", and
// "It explains a lot": what voice cannot finish waits without stopping the call, and a card is read short.
test("next by voice says once that a decision needing a screen waits, keeps it, and reads short one that can be finished", async () => {
  const mate = firstMate();
  const { quick, facts } = sonnet(() => "SAY: The Slack post waits for later.");
  const { bridge, calls } = rig(mate.axi, { quick });
  const add = (id: string, title: string, from: string, body: string, actions: { id: string; label: string }[]) => {
    mate.cards.push({ id, kind: "decision", title, from });
    mate.bodies[id] = body;
    mate.actions[id] = actions;
  };
  add("integration-ask-1", "Post to Slack?", "SCR-1", "<p>A message.</p>", [{ id: "not-now", label: "Not now" }, { id: "once", label: "Only this time" }]);
  for (const [id, title] of [["a", "Build the lamp?"], ["b", "Paint the door?"]] as const)
    add(id, title, "DOTF-7", "<p>It was asked for today. Here are many more words about it.</p><details>Folded</details>", [{ id: "yes", label: "Do it" }, { id: "no", label: "Wait" }]);
  bridge.state.waiting = true;
  await bridge.syncCards();
  for (let i = 0; i < 3; i++) await bridge.handleEvent(voice("next"), "T1");
  assert.deepEqual(threaded(calls).map(([, text]) => text), [
    '"Post to Slack" waits for later, voice cannot finish it. Build the lamp? It was asked for today. Say one for Do it, two for Wait. 1 more waiting.',
    "Paint the door? It was asked for today. Say one for Do it, two for Wait.",
    "Nothing else waiting.",
  ]);
  assert.deepEqual(bridge.state.outbox.map((line) => line.card), ["integration-ask-1"]);
  await bridge.handleEvent(voice("what about the Slack post"), "T1");
  assert.match(facts[0] ?? "", /THE QUEUE \(0 waiting[^]*WAITING FOR LATER[^]*Post to Slack[^]*ALREADY SENT/);
});

test("misheard words after a read-back press nothing, whatever Sonnet answers, and end it", async () => {
  for (const heard of ["Manoim", "season for decision"])
    for (const line of ["NEXT", "SAY: Yes, approved.", "PASS: I heard yes."]) {
      const mate = firstMate();
      const { bridge } = rig(mate.axi, sonnet(() => line));
      await readBack(bridge, mate);
      await bridge.handleEvent(voice(heard), "T1");
      await bridge.handleEvent(voice("yes"), "T1");
      await bridge.idle();
      assert.equal(pressed(mate), 0);
      assert.equal(mate.said.at(-1), `${SHORT_PREFIX} yes`);
    }
});

test("while Sonnet thinks, typed words and next go through, and a later spoken order waits its turn", { timeout: 30_000 }, async () => {
  const mate = firstMate();
  let release = (_: string) => {};
  const held = new Promise<string>((r) => (release = r));
  const { bridge, calls } = rig(mate.axi, sonnet((asked) => (asked === "first" ? held : "PASS: I heard second.")));
  void bridge.handleEvent(voice("first"), "T1");
  void bridge.handleEvent(voice("second"), "T1");
  await bridge.handleEvent({ ...dm, ts: slackTs() }, "T1");
  await until(() => threaded(calls).length === 1);
  const ask = voice("next");
  await bridge.handleEvent(ask, "T1");
  assert.equal(threaded(calls).at(-1)?.[0], ask.ts);
  assert.deepEqual(mate.said, ["hello"]);
  release("PASS: I heard first.");
  await bridge.idle();
  assert.deepEqual(mate.said, ["hello", `${SHORT_PREFIX} first`, `${SHORT_PREFIX} second`]);
});

test("spoken words are kept when the bridge stops while Sonnet thinks, and reach the first mate on the next start", { timeout: 30_000 }, async () => {
  const mate = firstMate();
  let release = (_: string) => {};
  const held = new Promise<string>((r) => (release = r));
  const { bridge, stateFile } = rig(mate.axi, sonnet(() => held));
  void bridge.handleEvent(voice("what is waiting"), "T1");
  await until(() => bridge.state.inbox.length === 1);
  const again = rig(mate.axi, { stateFile });
  await again.bridge.retry();
  await again.bridge.idle();
  assert.deepEqual(mate.said, [`${SHORT_PREFIX} what is waiting`]);
  bridge.state.inbox = [];
  release("");
});

test("when Slack does not take the quick line, the first mate's answer is the thread's first reply", { timeout: 30_000 }, async () => {
  const mate = firstMate(() => null);
  const { bridge, calls, slack } = rig(mate.axi, sonnet((asked) => (asked.startsWith("merge") ? "PASS: I heard merge it." : "SAY: About it: fine.")));
  const [order, question] = [voice("merge it"), voice("how is it")];
  slack.refusals = 1;
  await bridge.handleEvent(order, "T1");
  slack.refusals = 1;
  await bridge.handleEvent(question, "T1");
  mate.reply(`${SHORT_PREFIX} merge it`, "Merged.");
  mate.reply(`${SHORT_PREFIX} how is it`, "It is fine.");
  await bridge.idle();
  assert.deepEqual(threaded(calls), [[order.ts, "Merged."], [question.ts, "It is fine."]]);
});

test("what goes wrong after a pass waits for next, since the phone reads only a thread's first reply", { timeout: 30_000 }, async () => {
  const mate = firstMate();
  mate.unreachable = true;
  const { bridge, calls } = rig(mate.axi, sonnet(() => "PASS: I heard merge it."));
  const event = voice("merge it");
  await bridge.handleEvent(event, "T1");
  await bridge.handleEvent(voice("next"), "T1");
  assert.equal(threaded(calls).filter(([thread]) => thread === event.ts).length, 1);
  assert.match(threaded(calls).at(-1)?.[1] ?? "", /merge it.*I cannot reach your first mate right now/);
});

test("with quick answers switched off, spoken words go straight to the first mate", async () => {
  const mate = firstMate();
  const { quick, facts } = sonnet(() => "SAY: About it: fine.");
  const { bridge } = rig(mate.axi, { quick, voice: { quick: false } });
  await bridge.handleEvent(voice("what is waiting"), "T1");
  await bridge.idle();
  assert.deepEqual(mate.said, [`${SHORT_PREFIX} what is waiting`]);
  assert.deepEqual(facts, []);
});

test("Claude Code is run on Sonnet with no tools, no settings, no saved session and no key, and killed once its time is up", { timeout: 30_000 }, async () => {
  const folder = dir();
  const claude = join(folder, "claude");
  const seen = join(folder, "seen.json");
  // Answers as `claude -p --output-format stream-json` does: one JSON message a line, the reply in the last.
  writeFileSync(claude, `#!${process.execPath}
const fs = require("node:fs");
process.stdin.on("data", (chunk) => {
  const asked = JSON.parse(String(chunk)).message.content;
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd(), asked, pid: process.pid }));
  if (asked === "hang") return setInterval(() => {}, 1000);
  console.log(JSON.stringify({ type: "system", subtype: "init" }));
  console.log(JSON.stringify({ type: "result", is_error: asked === "fail", result: asked === "fail" ? "Not logged in" : "NEXT" }));
});
`);
  chmodSync(claude, 0o755);
  process.env.ANTHROPIC_API_KEY = "stand-in";
  try {
    const quick = quickOf(claude, join(folder, "empty"));
    const never = new AbortController().signal;
    assert.equal(await quick(Promise.resolve("facts"), never), "NEXT");
    const { args, env, cwd, asked } = JSON.parse(readFileSync(seen, "utf8"));
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    assert.equal(asked, "facts");
    assert.deepEqual([after("--model"), after("--effort"), after("--tools"), after("--setting-sources")], ["claude-sonnet-5-6", "low", "", ""]);
    for (const flag of ["-p", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"]) assert.ok(args.includes(flag), flag);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.match(cwd, /empty$/);
    await assert.rejects(quick(Promise.resolve("fail"), never), /Not logged in/);
    await assert.rejects(quickOf(join(folder, "missing"), folder)(Promise.resolve("facts"), never), /ENOENT/);
    const stop = new AbortController();
    const hung = quick(Promise.resolve("hang"), stop.signal);
    await until(() => JSON.parse(readFileSync(seen, "utf8") || "{}").asked === "hang");
    const { pid } = JSON.parse(readFileSync(seen, "utf8"));
    stop.abort();
    await assert.rejects(hung);
    await until(() => {
      try {
        return !process.kill(pid, 0);
      } catch {
        return true;
      }
    });
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});
