/// <reference path="../types/zcc.d.ts" />

// Compile-time coverage of the channel history declarations in types/zcc.d.ts;
// see Types.test.ts. The ZCC global is never loaded here.

const replayHistory = (session: ZCC.Session, since: number): Promise<number[]> =>
  session.getHistory({ since, channel: 'Front' }).then(({ messages }) =>
    Promise.all(
      messages.map((message: ZCC.HistoryMessage) => {
        if (message.type === 'audio' && message.playable) {
          return session.playHistoryMessage(message.message_id, { since }).then((r) => r.stream_id);
        }
        if (message.type === 'image' && message.available) {
          return session.getHistoryImage(message.message_id, () => undefined).then((r) => r.message_id);
        }
        return session.stopHistoryMessage().then(() => message.ts);
      })
    )
  );
const historyListener: ZCC.SessionEvents['status'] = (status) => status.history_supported === true;

describe('types/zcc.d.ts history', () => {
  it('describes the history methods and history_supported', () => {
    expect(typeof replayHistory).toBe('function');
    expect(historyListener({ command: 'on_channel_status', channel: 'Front', status: 'online', history_supported: true })).toBe(true);
  });
});
