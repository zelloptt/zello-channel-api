/// <reference path="../types/zcc.d.ts" />

// Compile-time coverage of types/zcc.d.ts: ts-jest type-checks this file, so a
// declaration that drifts from the API breaks the suite. The runtime assertions
// are deliberately trivial; the ZCC global is never loaded here.

const sessionOptions: ZCC.SessionOptions = {
  serverUrl: 'wss://zellowork.io/ws/example',
  username: 'me',
  authToken: 'token',
  tokenVersion: 'ls-v1',
  channels: ['Front', 'Back'],
  muteIncomingAudio: true,
  maxConnectAttempts: 1
};

// Type-checked only: the ZCC global is not loaded, so the recorder is built lazily.
const replayFor = (pcm: Float32Array): ZCC.ReplayRecorder => new ZCC.ReplayRecorder(pcm, 16000);
const opusReplayFor = (frames: Uint8Array[]): ZCC.VoiceMessageOptions => ({
  channels: ['Front'],
  encoder: false,
  encoderFrameSize: 20,
  recorder: new ZCC.OpusReplayRecorder(frames, 20)
});
const voiceOptionsFor = (recorder: ZCC.Recorder): ZCC.VoiceMessageOptions => ({
  channels: ['Front', 'Back'],
  recorder
});
const voiceOptions: ZCC.VoiceMessageOptions = {
  channels: ['Front', 'Back'],
  encoderFrameSize: 20,
  beforeRecording: (result) => new Promise<void>((resolve) => setTimeout(resolve, result.stream_id))
};

const describeSession = (session: ZCC.Session): Promise<string[]> =>
  session
    .whenChannelsReady(4000)
    .then((ready: boolean) => (ready ? session.options.channels : []));

const onStart: ZCC.Callback<ZCC.VoiceMessageStartResult> = (err, result) => {
  if (!err && result) {
    const accepted: number = result.stream_id;
    const perChannel: ZCC.ChannelStreamResults = result.streams;
    return accepted + Object.keys(perChannel).length;
  }
  return undefined;
};

const profilesListener: ZCC.SessionEvents['user_profiles'] = (profiles) =>
  profiles.filter((p: ZCC.UserProfile) => p.profile_ts !== undefined).map((p) => p.profile_picture_thumb ?? p.display_name);
// type-only: the ZCC global is not loaded
const profilesEvent: typeof ZCC.Constants.EVENT_USER_PROFILES = 'user_profiles';

const statusListener: ZCC.SessionEvents['status'] = (status) => status.users_online;
const endedListener: ZCC.SessionEvents['outgoing_voice_did_stop'] = (streamId, channel) =>
  `${streamId}:${channel ?? ''}`;
const progressListener: ZCC.OutgoingMessageEvents['replay_progress'] = (sent, total) => sent / total;
// A 1:1 message names the other party in `username` where a channel message names its channel.
const conversationOf = (event: ZCC.TextMessageEvent): string => event.channel ?? `@${event.username}`;
const directText: ZCC.TargetOptions & { text: string } = { username: 'watson', text: 'Come at once' };
const directVoice: ZCC.VoiceMessageOptions = { username: 'watson' };
const stoppedListener: ZCC.OutgoingMessageEvents['stopped'] = (result) =>
  result.stream_id === null ? 0 : Object.keys(result.streams).length;

describe('types/zcc.d.ts', () => {
  it('describes the public surface the console and demo use', () => {
    expect(sessionOptions.channels).toEqual(['Front', 'Back']);
    expect(voiceOptions.encoderFrameSize).toBe(20);
    expect(typeof replayFor).toBe('function');
    expect(typeof opusReplayFor).toBe('function');
    expect(typeof voiceOptionsFor).toBe('function');
    expect(typeof describeSession).toBe('function');
    expect(typeof onStart).toBe('function');
    expect(statusListener({ command: 'on_channel_status', channel: 'Front', status: 'online', users_online: 3 })).toBe(3);
    expect(endedListener(7, 'Front')).toBe('7:Front');
    expect(profilesEvent).toBe('user_profiles');
    expect(
      profilesListener([
        { username: 'sam', display_name: 'Sam', profile_ts: 1, profile_picture_thumb: 'thumb.jpg' },
        { username: 'kim', display_name: 'Kim' }
      ])
    ).toEqual(['thumb.jpg']);
    expect(progressListener(1, 2)).toBe(0.5);
    expect(stoppedListener({ stream_id: null, streams: {} })).toBe(0);
    expect(conversationOf({ username: 'watson', from: 'watson', message_id: 1, text: 'hi' })).toBe('@watson');
    expect(directText.username).toBe(directVoice.username);
  });
});
