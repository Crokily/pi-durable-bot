import type { Address, ChannelSink } from "../../src/core/channel.ts";

export function trackPresses(sink: ChannelSink): Address[] {
  const presses: Address[] = [];
  const receive = sink.receive;
  sink.receive = async (eventId, raw, once) => {
    await receive(eventId, raw, once);
    if (once === undefined) return;
    const first = !presses.includes(once.message);
    presses.push(once.message);
    if (first) return "first";
  };
  return presses;
}
