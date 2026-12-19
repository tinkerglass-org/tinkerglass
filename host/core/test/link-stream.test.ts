// The client's side of streams: frames of a channel go to their stream, StreamClosed ends it, and
// the send queue keeps one stream frame in flight so a control frame waits for at most that one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ClientMessage, ServerMessage } from "../src/gen/tinkerglass-control.ts";
import { Code, ControlLink, FrameReader, PAYLOAD_MAX, PROTOCOL, Role, STREAM_CHUNK, frame, type Pipe } from "../src/link.ts";

const CHANNEL = 7;

/** A server that welcomes, opens streams on CHANNEL and answers status; `hold` keeps each send
 *  pending until `release`, so the test sees what is in flight. */
function fakeServer() {
  const reader = new FrameReader();
  const out: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  const push = (b: Uint8Array) => { out.push(b); wake?.(); };
  const answer = (m: ServerMessage) => push(frame(ServerMessage.encode(m).finish()));
  const sent: { channel: number; size: number; done: boolean }[] = [];
  const gates: (() => void)[] = [];
  let hold = false;
  const pipe: Pipe = {
    async send(data) {
      for (const f of reader.push(data)) {
        const entry = { channel: f.channel, size: f.payload.length, done: false };
        sent.push(entry);
        if (f.channel) continue;
        const m = ClientMessage.decode(f.payload).body;
        if (m?.$case === "hello") answer({ body: { $case: "welcome", value: { protocol: PROTOCOL, version: "test", interface: 0 } } });
        if (m?.$case !== "request") continue;
        const id = m.value.id, body = m.value.body;
        if (body?.$case === "streamOpen")
          answer({ body: { $case: "response", value: { id, code: Code.OK, message: "", body: { $case: "streamOpened", value: { channel: CHANNEL } } } } });
        else answer({ body: { $case: "response", value: { id, code: Code.OK, message: "", body: undefined } } });
      }
      const entry = sent.at(-1)!;
      if (hold) await new Promise<void>((ok) => gates.push(ok));
      entry.done = true;
    },
    async recv() {
      while (!out.length) await new Promise<void>((ok) => { wake = ok; });
      wake = null;
      return out.shift()!;
    },
    close: async () => {},
  };
  return {
    link: new ControlLink(pipe), sent, push, answer,
    hold: (on: boolean) => { hold = on; },
    release: () => gates.shift()?.(),
  };
}

const tick = () => new Promise((ok) => setTimeout(ok, 10));

test("frames carry their channel; a stream's may be larger than a control message's, nothing else", () => {
  const big = new Uint8Array(STREAM_CHUNK).fill(1);
  const f = frame(big, CHANNEL);
  assert.deepEqual([...f.subarray(0, 4)], [0x54, 1, CHANNEL, 0]);
  assert.throws(() => frame(big), /control frame of 65536 bytes is too large/);
  assert.throws(() => frame(new Uint8Array(STREAM_CHUNK + 1), 1), /stream frame/);
  const r = new FrameReader();
  // split anywhere: joined again; a control frame over PAYLOAD_MAX or byte 3 set is dropped
  const both = new Uint8Array([...frame(Uint8Array.of(9)), ...f]);
  assert.deepEqual(r.push(both.subarray(0, 5)), []);
  const got = r.push(both.subarray(5));
  assert.deepEqual(got.map((x) => [x.channel, x.payload.length]), [[0, 1], [CHANNEL, STREAM_CHUNK]]);
  const bad = frame(new Uint8Array(PAYLOAD_MAX + 1), 1);
  bad[2] = 0;
  assert.deepEqual(new FrameReader().push(bad), []);
  const flagged = frame(Uint8Array.of(1));
  flagged[3] = 1;
  assert.deepEqual(new FrameReader().push(flagged), []);
});

test("a stream's frames reach it in order, other channels' do not; StreamClosed ends it with why", async () => {
  const s = fakeServer();
  await s.link.hello(Role.CLI, "test", 500);
  const st = await s.link.openStream("demo");
  assert.equal(st.channel, CHANNEL);
  s.push(frame(Uint8Array.of(1, 2), CHANNEL));
  s.push(frame(Uint8Array.of(66), CHANNEL + 1));            // no such stream: dropped
  s.push(frame(Uint8Array.of(3), CHANNEL));
  assert.deepEqual([...await st.recv()], [1, 2]);
  assert.deepEqual([...await st.recv()], [3]);
  s.answer({ body: { $case: "event", value: { body: { $case: "streamClosed", value: { channel: CHANNEL, reason: "the mod stopped reading" } } } } });
  assert.equal(await st.ended, "the mod stopped reading");
  await assert.rejects(st.recv(), /the stream ended: the mod stopped reading/);
  await assert.rejects(st.send(Uint8Array.of(1)), /the stream ended/);
  assert.equal(s.link.lost, null, "the link goes on");
});

test("the send queue: one stream frame in flight, control frames go out past the waiting ones", async () => {
  const s = fakeServer();
  await s.link.hello(Role.CLI, "test", 500);
  const st = await s.link.openStream("demo");
  const before = s.sent.length;
  s.hold(true);
  const sending = st.send(new Uint8Array(3 * STREAM_CHUNK + 10));   // four frames
  await tick();
  const inFlight = () => s.sent.slice(before).filter((x) => x.channel === CHANNEL && !x.done).length;
  assert.equal(inFlight(), 1, "one stream frame at a time");
  const status = s.link.status().catch(() => {});
  await tick();
  assert.deepEqual(s.sent.slice(before).map((x) => x.channel), [CHANNEL, 0], "the request is not queued behind the stream");
  s.hold(false);
  s.release();                                       // the stream frame in flight
  s.release();                                       // the request
  await sending;
  await status;
  const order = s.sent.slice(before).map((x) => x.channel);
  assert.deepEqual(order, [CHANNEL, 0, CHANNEL, CHANNEL, CHANNEL]);
  assert.deepEqual(s.sent.slice(before).filter((x) => x.channel).map((x) => x.size), [STREAM_CHUNK, STREAM_CHUNK, STREAM_CHUNK, 10]);
});

test("closing a stream drops its waiting frames and tells the goggles; the link's end ends every stream", async () => {
  const s = fakeServer();
  await s.link.hello(Role.CLI, "test", 500);
  const st = await s.link.openStream("demo");
  const before = s.sent.length;
  s.hold(true);
  const sending = st.send(new Uint8Array(2 * STREAM_CHUNK));
  sending.catch(() => {});
  await tick();
  s.hold(false);
  const closing = st.close();
  s.release();
  await closing;
  await assert.rejects(sending, /the stream ended: closed/);
  const after = s.sent.slice(before);
  assert.deepEqual(after.map((x) => x.channel), [CHANNEL, 0], "the waiting frame never went; StreamClose did");
  const other = await s.link.openStream("demo");
  await s.link.close();
  assert.equal(await other.ended, "closed");
});
