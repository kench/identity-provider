import type {InboundFederationTriggerEvent} from 'aws-lambda';

import {inboundFederation} from '../lambda/inbound_federation';
import type {Teams} from '../lambda/teams_store';

import {fakeTwitch} from './fake_twitch';

function event(
  providerName: string,
  attributes: InboundFederationTriggerEvent['request']['attributes'] = {
    tokenResponse: {access_token: 'user-token', token_type: 'bearer'},
    // Not our client ID: the trigger mustn't use it.
    idToken: {sub: '111', aud: 'not-our-client'},
  },
): InboundFederationTriggerEvent {
  return {
    version: '1',
    region: 'us-west-2',
    userPoolId: 'us-west-2_test',
    userName: `${providerName}_111`,
    callerContext: {awsSdkVersion: 'test', clientId: 'client'},
    triggerSource: 'InboundFederation_ExternalProvider',
    request: {providerName, providerType: 'OIDC', attributes},
    response: {userAttributesToMap: {}},
  };
}

function fakeTeams(channels: string[] = ['12345', '67890']) {
  const stored: {sub: string; channels: string[]}[] = [];
  const teams: Teams = {
    teamsOf: async () => [],
    teamScopes: async () => ({mode: 'off', canary: []}),
    ruleChannels: async () => new Set(channels),
    putModeratedChannels: async (sub, found) => {
      stored.push({sub, channels: [...found]});
    },
  };
  return {teams, stored};
}

const moderating = (ids: string[]) =>
  fakeTwitch({
    '/helix/moderation/channels': () => ({
      body: {data: ids.map(broadcaster_id => ({broadcaster_id}))},
    }),
  });

const clientId = () => 'twitch-client';

let logs: string[];

beforeEach(() => {
  logs = [];
  const log = (line: string) => {
    logs.push(line);
  };
  jest.spyOn(console, 'log').mockImplementation(log);
  jest.spyOn(console, 'error').mockImplementation(log);
});

describe('inbound federation trigger', () => {
  it('stores the rule channels a Twitch user moderates', async () => {
    const {teams, stored} = fakeTeams();
    const twitch = moderating(['67890', '42']);
    const trigger = inboundFederation(
      () => teams,
      () => 'on',
      twitch,
      clientId,
    );
    const result = await trigger(event('Twitch'));
    expect(stored).toEqual([{sub: '111', channels: ['67890']}]);
    expect(result.response).toEqual({userAttributesToMap: {}});
    const [request] = twitch.requests;
    expect(request.url.searchParams.get('user_id')).toBe('111');
    expect(request.init.headers).toEqual({
      Authorization: 'Bearer user-token',
      'Client-Id': 'twitch-client',
    });
    expect(request.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('stores an empty list for someone who moderates none of them', async () => {
    const {teams, stored} = fakeTeams();
    const trigger = inboundFederation(
      () => teams,
      () => 'on',
      moderating([]),
      clientId,
    );
    await trigger(event('Twitch'));
    expect(stored).toEqual([{sub: '111', channels: []}]);
  });

  it('only logs in log mode, never the token', async () => {
    const {teams, stored} = fakeTeams();
    const twitch = moderating(['67890']);
    for (const mode of ['log', undefined]) {
      const trigger = inboundFederation(
        () => teams,
        () => mode,
        twitch,
        clientId,
      );
      expect((await trigger(event('Twitch'))).response).toEqual({
        userAttributesToMap: {},
      });
    }
    expect(stored).toEqual([]);
    expect(twitch.requests).toEqual([]);
    expect(logs).toHaveLength(2);
    expect(JSON.parse(logs[0])).toEqual({
      message: 'inbound federation',
      provider: 'Twitch',
      hasAccessToken: true,
      mode: 'log',
    });
    expect(logs.join()).not.toContain('user-token');
  });

  it('leaves Google sign-ins alone', async () => {
    const {teams, stored} = fakeTeams();
    const twitch = moderating([]);
    const trigger = inboundFederation(
      () => teams,
      () => 'on',
      twitch,
      clientId,
    );
    await trigger(event('Google'));
    expect(stored).toEqual([]);
    expect(twitch.requests).toEqual([]);
  });

  it('asks Twitch nothing when no rule names a channel', async () => {
    const {teams, stored} = fakeTeams([]);
    const twitch = moderating(['1']);
    const trigger = inboundFederation(
      () => teams,
      () => 'on',
      twitch,
      clientId,
    );
    await trigger(event('Twitch'));
    expect(stored).toEqual([]);
    expect(twitch.requests).toEqual([]);
  });

  it('skips a sign-in without an access token', async () => {
    const {teams, stored} = fakeTeams();
    const trigger = inboundFederation(
      () => teams,
      () => 'on',
      moderating([]),
      clientId,
    );
    const result = await trigger(event('Twitch', {idToken: {sub: '111'}}));
    expect(stored).toEqual([]);
    expect(JSON.parse(logs[0])['hasAccessToken']).toBe(false);
    expect(result.response).toEqual({userAttributesToMap: {}});
  });

  describe('never fails the sign-in', () => {
    async function expectNoFailure(
      teams: Teams,
      twitch: ReturnType<typeof fakeTwitch>,
      signIn: InboundFederationTriggerEvent,
    ) {
      const trigger = inboundFederation(
        () => teams,
        () => 'on',
        twitch,
        clientId,
      );
      expect((await trigger(signIn)).response).toEqual({
        userAttributesToMap: {},
      });
      expect(logs.some(line => line.includes('not checked'))).toBe(true);
      expect(logs.join()).not.toContain('user-token');
    }

    it('when the rules are unreadable', async () => {
      const {teams} = fakeTeams();
      await expectNoFailure(
        {
          ...teams,
          ruleChannels: async () => {
            throw new Error('DynamoDB is down');
          },
        },
        moderating([]),
        event('Twitch'),
      );
    });

    it('when Twitch answers 401, logging what it says of the token', async () => {
      const {teams, stored} = fakeTeams();
      const twitch = fakeTwitch({
        '/helix/moderation/channels': () => ({
          status: 401,
          body: {message: 'Missing scope: user:read:moderated_channels'},
        }),
        '/oauth2/validate': () => ({
          body: {
            client_id: 'twitch-client',
            login: 'someone',
            scopes: ['openid'],
            user_id: '111',
            expires_in: 3600,
          },
        }),
      });
      await expectNoFailure(teams, twitch, event('Twitch'));
      expect(stored).toEqual([]);
      const lines = logs.slice(1).map(line => JSON.parse(line));
      expect(lines).toEqual([
        {
          message: 'Twitch token refused',
          scopes: ['openid'],
          clientIdMatches: true,
          userIdMatches: true,
          expiresIn: 3600,
        },
        {
          message: 'moderated channels not checked',
          provider: 'Twitch',
          error:
            'Error: Twitch Get Moderated Channels answered 401: ' +
            'Missing scope: user:read:moderated_channels',
        },
      ]);
      expect(logs.join()).not.toContain('someone');
      expect(twitch.requests[1].init.signal).toBe(
        twitch.requests[0].init.signal,
      );
    });

    it('when Twitch answers 401 and the token check fails too', async () => {
      const {teams} = fakeTeams();
      await expectNoFailure(
        teams,
        fakeTwitch({
          '/helix/moderation/channels': () => ({status: 401}),
          '/oauth2/validate': () => ({
            status: 401,
            body: {message: 'invalid access token'},
          }),
        }),
        event('Twitch'),
      );
      expect(JSON.parse(logs[1])).toEqual({
        message: 'Twitch token refused',
        validateError:
          'Error: Twitch Validate Token answered 401: invalid access token',
      });
    });

    it('without a token check when Twitch answers 500', async () => {
      const {teams} = fakeTeams();
      const twitch = fakeTwitch({
        '/helix/moderation/channels': () => ({status: 500}),
      });
      await expectNoFailure(teams, twitch, event('Twitch'));
      expect(twitch.requests).toHaveLength(1);
    });

    it("when Twitch's ID token has no sub", async () => {
      const {teams, stored} = fakeTeams();
      await expectNoFailure(
        teams,
        moderating([]),
        event('Twitch', {
          tokenResponse: {access_token: 'user-token'},
          idToken: {aud: 'not-our-client'},
        }),
      );
      expect(stored).toEqual([]);
    });

    it('when our Twitch client ID is not set', async () => {
      const {teams, stored} = fakeTeams();
      const twitch = moderating([]);
      const trigger = inboundFederation(
        () => teams,
        () => 'on',
        twitch,
        () => undefined,
      );
      expect((await trigger(event('Twitch'))).response).toEqual({
        userAttributesToMap: {},
      });
      expect(JSON.parse(logs[1])['error']).toBe(
        'Error: TWITCH_CLIENT_ID is not set',
      );
      expect(twitch.requests).toEqual([]);
      expect(stored).toEqual([]);
    });
  });
});
