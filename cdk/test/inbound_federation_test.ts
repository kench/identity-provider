import type {InboundFederationTriggerEvent} from 'aws-lambda';

import {inboundFederation} from '../lambda/inbound_federation';
import type {Teams} from '../lambda/teams_store';

import {fakeTwitch} from './fake_twitch';

function event(
  providerName: string,
  attributes: InboundFederationTriggerEvent['request']['attributes'] = {
    tokenResponse: {access_token: 'user-token', token_type: 'bearer'},
    idToken: {sub: '111', aud: 'twitch-client'},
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

function fakeTeams(channels: string[] = ['86052737', '257682042']) {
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
    const twitch = moderating(['257682042', '42']);
    const trigger = inboundFederation(
      () => teams,
      () => 'on',
      twitch,
    );
    const result = await trigger(event('Twitch'));
    expect(stored).toEqual([{sub: '111', channels: ['257682042']}]);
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
    );
    await trigger(event('Twitch'));
    expect(stored).toEqual([{sub: '111', channels: []}]);
  });

  it('only logs in log mode, never the token', async () => {
    const {teams, stored} = fakeTeams();
    const twitch = moderating(['257682042']);
    for (const mode of ['log', undefined]) {
      const trigger = inboundFederation(
        () => teams,
        () => mode,
        twitch,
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

    it('when Twitch answers 401', async () => {
      const {teams, stored} = fakeTeams();
      await expectNoFailure(
        teams,
        fakeTwitch({'/helix/moderation/channels': () => ({status: 401})}),
        event('Twitch'),
      );
      expect(stored).toEqual([]);
    });

    it("when Twitch's ID token has no aud", async () => {
      const {teams, stored} = fakeTeams();
      await expectNoFailure(
        teams,
        moderating([]),
        event('Twitch', {
          tokenResponse: {access_token: 'user-token'},
          idToken: {sub: '111'},
        }),
      );
      expect(stored).toEqual([]);
    });
  });
});
