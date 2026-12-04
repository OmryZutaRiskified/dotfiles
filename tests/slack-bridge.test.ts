// Behavior checks for home/slack-bridge/bridge.ts, from the plan's intent: the
// captain's own direct messages reach the first mate, replies and cards come
// back as words, nobody else is heard, and a dropped Slack connection recovers.
// Stand-ins: a recording `infinitary-axi` script (the real command refuses
// programs Infinitary started) and a recording Slack Web API and socket.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Bridge, acceptsEvent, axiOf, blocksOf, cardText, redact, socketLoop, type Axi, type Web,
} from "../home/slack-bridge/bridge.ts";

const who = { teamId: "T1", memberId: "U1" };
const dm = { type: "message", channel_type: "im", user: "U1", team: "T1", text: "hello", ts: "100.1", channel: "D1" };
const dir = () => mkdtempSync(join(tmpdir(), "slack-bridge-test."));

function rig(axi: Axi, extra: Record<string, unknown> = {}) {
  const calls: { method: string; body: any }[] = [];
  let n = 0;
  const web: Web = async (method, body) => {
    calls.push({ method, body });
    return { ok: true, ts: `9${++n}.0`, channel: { id: "D1" } };
  };
  const stateFile = join(dir(), "state.json");
  const bridge = new Bridge({ who, web, axi, stateFile, log: () => {}, replyPollMs: 1, ...extra });
  return { bridge, calls, stateFile };
}

test("only the captain's plain direct message counts", () => {
  assert.equal(acceptsEvent(dm, "T1", who), true);
  assert.equal(acceptsEvent({ ...dm, user: "U2" }, "T1", who), false);
  assert.equal(acceptsEvent(dm, "T2", who), false);
  assert.equal(acceptsEvent({ ...dm, channel_type: "channel" }, "T1", who), false);
  assert.equal(acceptsEvent({ ...dm, subtype: "message_changed" }, "T1", who), false);
  assert.equal(acceptsEvent({ ...dm, bot_id: "B1" }, "T1", who), false);
});

test("a direct message is acknowledged with a reply, reaches the first mate and its reply is posted", async () => {
  const sent: string[][] = [];
  const { bridge, calls, stateFile } = rig(async (a) => {
    sent.push(a);
    return { sent: "yes", reply: "On it." };
  });
  await bridge.handleEvent(dm, "T1");
  assert.deepEqual(sent, [["say", "hello", "--wait", "--for", "50"]]);
  assert.deepEqual(calls.map((c) => [c.method, c.body.text]), [
    ["chat.postMessage", "Got your message."],
    ["chat.postMessage", "On it."],
  ]);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
});

test("a message from someone else reaches nothing", { timeout: 5000 }, async () => {
  const sent: string[][] = [];
  const { bridge, calls } = rig(async (a) => (sent.push(a), {}));
  await bridge.handleEvent({ ...dm, user: "U9" }, "T1");
  assert.deepEqual(sent, []);
  assert.deepEqual(calls, []);
});

test("a message is acknowledged at once even while an earlier one waits on the first mate", { timeout: 5000 }, async () => {
  let release: (v: unknown) => void = () => {};
  const { bridge, calls } = rig((a) => (a[1] === "slow" ? new Promise((r) => (release = r)) : Promise.resolve({ reply: "ok" })));
  const first = bridge.handleEvent({ ...dm, text: "slow", ts: "1.1" }, "T1");
  await new Promise((r) => setTimeout(r, 20));
  const second = bridge.handleEvent({ ...dm, text: "next", ts: "2.2" }, "T1");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.filter((c) => c.body.text === "Got your message.").length, 2);
  assert.ok(calls.every((c) => c.method !== "reactions.add"));
  release({ reply: "late" });
  await first;
  await second;
});

test("a retried Slack delivery of one message is sent once", async () => {
  const sent: string[][] = [];
  const { bridge } = rig(async (a) => (sent.push(a), { reply: "ok" }));
  await bridge.handleEvent(dm, "T1");
  await bridge.handleEvent(dm, "T1");
  assert.equal(sent.length, 1);
});

test("a reply that takes longer than the wait is found by polling the last turn", async () => {
  let polls = 0;
  const { bridge, calls } = rig(async (a) => {
    if (a[0] === "say") return { reply: "none yet after 50 s" };
    return ++polls < 3 ? { you: "hello", reply: null } : { you: "hello", reply: { text: "Done." } };
  });
  await bridge.handleEvent(dm, "T1");
  assert.equal(calls.at(-1)?.body.text, "Done.");
  assert.equal(polls, 3);
});

// Card shapes follow `infinitary-axi card list` and `card show` rows.
const decision = {
  list: { id: "c1", kind: "decision", title: "Merge the Slack bridge fix? It is ready.", from: "DOTF-13" },
  show: { id: "c1", actions: [{ id: "merge", label: "Merge", recommended: true }, { id: "wait", label: "Not yet", recommended: false }] },
};

test("a card is one sentence per task, posted once, edited when revised, and marked closed when it ends", async () => {
  let cards = [decision.list];
  const { bridge, calls } = rig(async (a) => {
    if (a[1] === "list") return { cards };
    if (a[1] === "show") return decision.show;
    return { replies: [] };
  });
  await bridge.syncCards();
  await bridge.syncCards();
  assert.deepEqual(calls.map((c) => c.method), ["conversations.open", "chat.postMessage"]);
  assert.equal(calls[1].body.text, "*DOTF-13*: Merge the Slack bridge fix? It is ready.\n1. Merge\n2. Not yet");
  cards = [{ ...decision.list, title: "Merge now?" }];
  await bridge.syncCards();
  assert.equal(calls.at(-1)?.method, "chat.update");
  cards = [];
  await bridge.syncCards();
  assert.equal(calls.at(-1)?.method, "chat.update");
  assert.match(calls.at(-1)?.body.text, /closed/);
});

test("replying with a number or a label in a decision's thread presses that choice", async () => {
  const sent: string[][] = [];
  const { bridge, calls } = rig(async (a) => {
    sent.push(a);
    if (a[1] === "list") return { cards: [decision.list] };
    if (a[1] === "show") return decision.show;
    return { replies: [] };
  });
  await bridge.syncCards();
  const ts = bridge.state.cards.c1.ts;
  await bridge.handleEvent({ ...dm, ts: "101.1", thread_ts: ts, text: "2" }, "T1");
  assert.deepEqual(sent.at(-1), ["card", "act", "c1", "wait"]);
  assert.equal(calls.at(-1)?.body.text, "Chose: Not yet");
  await bridge.handleEvent({ ...dm, ts: "102.1", thread_ts: ts, text: "Merge" }, "T1");
  assert.deepEqual(sent.at(-1), ["card", "act", "c1", "merge"]);
});

test("words that name no choice are sent to the card as a reply, with a hint to decide by number", async () => {
  const sent: string[][] = [];
  const { bridge, calls } = rig(async (a) => {
    sent.push(a);
    if (a[1] === "list") return { cards: [decision.list] };
    if (a[1] === "show") return decision.show;
    return { replies: [] };
  });
  await bridge.syncCards();
  await bridge.handleEvent({ ...dm, ts: "101.1", thread_ts: bridge.state.cards.c1.ts, text: "why so late?" }, "T1");
  assert.deepEqual(sent.at(-1), ["card", "reply", "c1", "why so late?"]);
  assert.match(calls.at(-1)?.body.text, /number or a label/);
});

test("a note has no choices, and the author's thread lines come back in its thread", async () => {
  const sent: string[][] = [];
  const { bridge, calls } = rig(async (a) => {
    sent.push(a);
    if (a[1] === "list") return { cards: [{ id: "n1", kind: "note", title: "Hello world was sent.", from: "DOTF-13" }] };
    if (a[1] === "show") return { id: "n1", actions: [] };
    return { replies: [{ who: "captain", text: "mine" }, { who: "crew", text: "from the card author" }] };
  });
  await bridge.syncCards();
  const ts = bridge.state.cards.n1.ts;
  assert.equal(calls[1].body.text, "*DOTF-13*: Hello world was sent.");
  assert.deepEqual(calls.filter((c) => c.body.thread_ts === ts).map((c) => c.body.text), ["from the card author"]);
  await bridge.handleEvent({ ...dm, ts: "101.1", thread_ts: ts, text: "1" }, "T1");
  assert.deepEqual(sent.at(-1), ["card", "reply", "n1", "1"]);
});

test("long words are split into blocks of at most 3,000 characters and cut past the cap", () => {
  const long = ("line of words\n").repeat(1000);
  const blocks = blocksOf(long);
  assert.ok(blocks.length > 1 && blocks.length <= 50);
  assert.ok(blocks.every((b) => b.length <= 3000));
  assert.match(blocks.at(-1) as string, /rest of this card is on your Mac/);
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
  const out = await axiOf(script)(["say", "a b; $(touch x)", "--wait"]);
  assert.deepEqual(out, { reply: "hi" });
  assert.equal(readFileSync(log, "utf8").trim(), "[say][a b; $(touch x)][--wait][--json]");
});

test("a dropped connection reconnects, events are acknowledged, and a refresh opens the next socket first", async () => {
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    sent: string[] = [];
    closed = false;
    onmessage: ((m: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    url: string;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: "hello" }) }), 1);
    }
    send(s: string) { this.sent.push(s); }
    close() { this.closed = true; this.onclose?.(); }
  }
  const realWs = globalThis.WebSocket;
  const realFetch = globalThis.fetch;
  (globalThis as any).WebSocket = FakeSocket;
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, url: "wss://stand-in" }))) as typeof fetch;
  const events: unknown[] = [];
  let stop = false;
  const loop = socketLoop({ appToken: "xapp-x", base: "http://stand-in", onEvent: (e) => events.push(e), log: () => {}, stopped: () => stop });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    await wait(30);
    sockets[0].onmessage?.({ data: JSON.stringify({ type: "events_api", envelope_id: "e1", payload: { event: { text: "x" } } }) });
    assert.deepEqual(sockets[0].sent, [JSON.stringify({ envelope_id: "e1" })]);
    assert.equal(events.length, 1);
    sockets[0].onmessage?.({ data: JSON.stringify({ type: "disconnect", reason: "refresh_requested" }) });
    await wait(30);
    assert.equal(sockets.length, 2);
    assert.equal(sockets[0].closed, true);
    sockets[1].close();
    await wait(1200);
    assert.equal(sockets.length, 3);
  } finally {
    stop = true;
    await loop;
    (globalThis as any).WebSocket = realWs;
    globalThis.fetch = realFetch;
  }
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
