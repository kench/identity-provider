import {
  TwitchError,
  appAccessToken,
  moderatedChannels,
  teamMembers,
  tokenInfo,
} from '../lambda/twitch';

import {fakeTwitch} from './fake_twitch';

describe('moderatedChannels', () => {
  it('follows the cursor and sends the user token and client ID', async () => {
    const twitch = fakeTwitch({
      '/helix/moderation/channels': url =>
        url.searchParams.get('after') === 'page2'
          ? {body: {data: [{broadcaster_id: '2'}], pagination: {}}}
          : {
              body: {
                data: [{broadcaster_id: '1'}, {broadcaster_login: 'no-id'}],
                pagination: {cursor: 'page2'},
              },
            },
    });
    expect(
      await moderatedChannels(twitch, {
        userToken: 'user-token',
        clientId: 'client',
        userId: '111',
      }),
    ).toEqual({channels: new Set(['1', '2']), truncated: false});
    expect(twitch.requests).toHaveLength(2);
    const [first] = twitch.requests;
    expect(first.url.searchParams.get('user_id')).toBe('111');
    expect(first.url.searchParams.get('first')).toBe('100');
    expect(first.init.headers).toEqual({
      Authorization: 'Bearer user-token',
      'Client-Id': 'client',
    });
  });

  it('stops at the page limit', async () => {
    const twitch = fakeTwitch({
      '/helix/moderation/channels': () => ({
        body: {data: [{broadcaster_id: '1'}], pagination: {cursor: 'more'}},
      }),
    });
    expect(
      await moderatedChannels(twitch, {
        userToken: 't',
        clientId: 'c',
        userId: '1',
        maxPages: 2,
      }),
    ).toEqual({channels: new Set(['1']), truncated: true});
    expect(twitch.requests).toHaveLength(2);
  });

  it('fails with the status only, never the token', async () => {
    const twitch = fakeTwitch({
      '/helix/moderation/channels': () => ({status: 401}),
    });
    const call = moderatedChannels(twitch, {
      userToken: 'secret-token',
      clientId: 'c',
      userId: '1',
    });
    await expect(call).rejects.toThrow(
      new TwitchError('Get Moderated Channels', 401),
    );
    await call.catch((error: Error) =>
      expect(error.message).not.toContain('secret-token'),
    );
  });

  it("keeps Twitch's error message", async () => {
    const twitch = fakeTwitch({
      '/helix/moderation/channels': () => ({
        status: 401,
        body: {
          error: 'Unauthorized',
          status: 401,
          message: 'Missing scope: user:read:moderated_channels',
        },
      }),
    });
    const call = moderatedChannels(twitch, {
      userToken: 'user-token',
      clientId: 'c',
      userId: '1',
    });
    await expect(call).rejects.toThrow(
      'Twitch Get Moderated Channels answered 401: ' +
        'Missing scope: user:read:moderated_channels',
    );
    await call.catch((error: TwitchError) =>
      expect(error.detail).toBe('Missing scope: user:read:moderated_channels'),
    );
  });

  it('drops an error message that holds the token', async () => {
    const twitch = fakeTwitch({
      '/helix/moderation/channels': () => ({
        status: 401,
        body: {message: 'bad token secret-token'},
      }),
    });
    const call = moderatedChannels(twitch, {
      userToken: 'secret-token',
      clientId: 'c',
      userId: '1',
    });
    await expect(call).rejects.toThrow(
      new TwitchError('Get Moderated Channels', 401),
    );
    await call.catch((error: Error) =>
      expect(error.message).not.toContain('secret-token'),
    );
  });

  it('cuts a long error message', async () => {
    const twitch = fakeTwitch({
      '/helix/moderation/channels': () => ({
        status: 400,
        body: {message: 'x'.repeat(500)},
      }),
    });
    await moderatedChannels(twitch, {
      userToken: 't',
      clientId: 'c',
      userId: '1',
    }).catch((error: TwitchError) => expect(error.detail).toHaveLength(200));
    expect.assertions(1);
  });
});

describe('tokenInfo', () => {
  it("returns the token's client, user and scopes", async () => {
    const twitch = fakeTwitch({
      '/oauth2/validate': () => ({
        body: {
          client_id: 'client',
          login: 'someone',
          scopes: ['openid', 'user:read:moderated_channels', 7],
          user_id: '111',
          expires_in: 3600,
        },
      }),
    });
    expect(await tokenInfo(twitch, 'user-token')).toEqual({
      clientId: 'client',
      userId: '111',
      scopes: ['openid', 'user:read:moderated_channels'],
      expiresIn: 3600,
    });
    expect(twitch.requests[0].init.headers).toEqual({
      Authorization: 'OAuth user-token',
    });
  });

  it('copes with a body missing every field', async () => {
    const twitch = fakeTwitch({'/oauth2/validate': () => ({body: {}})});
    expect(await tokenInfo(twitch, 't')).toEqual({
      clientId: undefined,
      userId: undefined,
      scopes: [],
      expiresIn: undefined,
    });
  });

  it("fails with Twitch's message for an invalid token", async () => {
    const twitch = fakeTwitch({
      '/oauth2/validate': () => ({
        status: 401,
        body: {status: 401, message: 'invalid access token'},
      }),
    });
    await expect(tokenInfo(twitch, 'user-token')).rejects.toThrow(
      'Twitch Validate Token answered 401: invalid access token',
    );
  });
});

describe('appAccessToken', () => {
  it('uses the client credentials grant', async () => {
    const twitch = fakeTwitch({
      '/oauth2/token': () => ({body: {access_token: 'app-token'}}),
    });
    expect(await appAccessToken(twitch, 'client', 'secret')).toBe('app-token');
    const [request] = twitch.requests;
    expect(request.init.method).toBe('POST');
    expect(
      Object.fromEntries(new URLSearchParams(String(request.init.body))),
    ).toEqual({
      client_id: 'client',
      client_secret: 'secret',
      grant_type: 'client_credentials',
    });
  });

  it.each([{status: 400}, {body: {}}])('fails on %j', async answer => {
    const twitch = fakeTwitch({'/oauth2/token': () => answer});
    await expect(appAccessToken(twitch, 'c', 's')).rejects.toThrow(
      'Twitch token answered',
    );
  });
});

describe('teamMembers', () => {
  it("returns the team's user IDs", async () => {
    const twitch = fakeTwitch({
      '/helix/teams': url => ({
        body: {
          data: [
            {
              id: url.searchParams.get('id'),
              users: [{user_id: '1'}, {user_id: '2'}, {user_login: 'x'}],
            },
          ],
        },
      }),
    });
    expect(
      await teamMembers(twitch, {appToken: 'a', clientId: 'c', teamId: '3685'}),
    ).toEqual(new Set(['1', '2']));
    expect(twitch.requests[0].url.searchParams.get('id')).toBe('3685');
  });

  it('returns no one for a team with no members', async () => {
    const twitch = fakeTwitch({'/helix/teams': () => ({body: {data: [{}]}})});
    expect(
      await teamMembers(twitch, {appToken: 'a', clientId: 'c', teamId: '1'}),
    ).toEqual(new Set());
  });

  it('returns undefined for no such team', async () => {
    const twitch = fakeTwitch({'/helix/teams': () => ({body: {data: []}})});
    expect(
      await teamMembers(twitch, {appToken: 'a', clientId: 'c', teamId: '1'}),
    ).toBeUndefined();
  });

  it('fails on an error status', async () => {
    const twitch = fakeTwitch({'/helix/teams': () => ({status: 500})});
    await expect(
      teamMembers(twitch, {appToken: 'a', clientId: 'c', teamId: '1'}),
    ).rejects.toThrow('Twitch Get Teams answered 500');
  });
});
