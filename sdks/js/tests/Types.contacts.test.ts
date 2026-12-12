/// <reference path="../types/zcc.d.ts" />

// Compile-time coverage of the contacts declarations in types/zcc.d.ts; see
// Types.test.ts. The ZCC global is never loaded here.

const contactNames = (session: ZCC.Session): Promise<string[]> =>
  session
    .getContacts()
    .then(({ users, channels }) => [
      ...users.map((u: ZCC.ContactUser) => `${u.display_name}:${u.status ?? 'unknown'}`),
      ...channels.filter((c) => c.team || c.dispatch).map((c) => c.name)
    ]);
const dispatchers = (session: ZCC.Session): Promise<string[]> =>
  session.getChannelUsers('Front').then(({ users }) => users.filter((u) => u.dispatcher).map((u) => u.username));
const onChannelUsers: ZCC.Callback<ZCC.ChannelUsersResult> = (err, result) => (err ? 0 : result?.users.length);

describe('types/zcc.d.ts contacts', () => {
  it('describes getContacts and getChannelUsers', () => {
    expect(typeof contactNames).toBe('function');
    expect(typeof dispatchers).toBe('function');
    expect(onChannelUsers(null, { users: [{ username: 'sam', display_name: 'Sam' }] })).toBe(1);
  });
});
