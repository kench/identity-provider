import {HELIOS_CONTROL_URL} from '../lambda/helios_control';
import {handler as preSignUp} from '../lambda/pre_sign_up';
import {preTokenGeneration} from '../lambda/pre_token_generation';
import {MCP_SCOPE} from '../lambda/mcp_server';
import {DENIED_MESSAGE} from '../lambda/sign_in_policy';
import {GOOGLE, TWITCH} from '../lambda/sign_in_providers';
import type {TeamScopes} from '../lambda/teams_items';
import type {Team, Teams, User} from '../lambda/teams_store';

import {
  fakeAllowlist,
  preSignUpEvent,
  preTokenGenerationEvent,
} from './fake_events';

const allowlist = () => fakeAllowlist([TWITCH.issuer, '12345']);

const WORKSPACE: Team = {
  id: '0194a3b2-7c1d-7e2f-8a3b-000000000001',
  name: 'Kenley Workspace',
};
const MODERATORS: Team = {
  id: '0194a3b2-7c1d-7e2f-8a3b-000000000002',
  name: 'Channel moderators',
};

const READ = `${HELIOS_CONTROL_URL}/read`;
const WRITE = `${HELIOS_CONTROL_URL}/write`;

/** Teams that put each user (`<iss>#<sub>`) in the given teams. */
function fakeTeams(
  members: Record<string, Team[]>,
  scopes: TeamScopes = {mode: 'on', canary: []},
): Teams & {asked: User[]} {
  const asked: User[] = [];
  return {
    asked,
    teamsOf: async user => {
      asked.push(user);
      return members[`${user.issuer}#${user.sub}`] ?? [];
    },
    teamScopes: async () => scopes,
    ruleChannels: async () => new Set(),
    putModeratedChannels: async () => {},
  };
}

const noTeams = () => fakeTeams({});

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('pre sign-up trigger', () => {
  it('lets every federated user of our providers sign up unchanged', async () => {
    // Who may sign in is decided at token time (LLD 16, section 7.5).
    for (const userName of ['Google_999', 'Twitch_12345', 'Twitch_67890']) {
      const event = preSignUpEvent(userName);
      expect(await preSignUp(event)).toEqual(preSignUpEvent(userName));
    }
  });

  it('refuses users of other providers', async () => {
    await expect(preSignUp(preSignUpEvent('Facebook_1'))).rejects.toThrow(
      DENIED_MESSAGE,
    );
  });

  it.each(['PreSignUp_SignUp', 'PreSignUp_AdminCreateUser'] as const)(
    'refuses local users (%s)',
    async triggerSource => {
      await expect(
        preSignUp(preSignUpEvent('Google_999', triggerSource)),
      ).rejects.toThrow(DENIED_MESSAGE);
    },
  );
});

describe('pre token generation trigger', () => {
  it.each([
    ['Google_999', GOOGLE.issuer, '999'],
    ['Twitch_12345', TWITCH.issuer, '12345'],
  ])(
    'adds the upstream identity of %s to both tokens',
    async (userName, issuer, sub) => {
      const trigger = preTokenGeneration(allowlist, noTeams);
      const event = await trigger(preTokenGenerationEvent(userName));
      const claims = {idp_iss: issuer, idp_sub: sub};
      expect(event.response).toEqual({
        claimsAndScopeOverrideDetails: {
          idTokenGeneration: {claimsToAddOrOverride: claims},
          accessTokenGeneration: {claimsToAddOrOverride: claims},
        },
      });
    },
  );

  it('refuses Twitch users on neither the allowlist nor a team', async () => {
    const trigger = preTokenGeneration(allowlist, noTeams);
    await expect(
      trigger(preTokenGenerationEvent('Twitch_67890')),
    ).rejects.toThrow(DENIED_MESSAGE);
  });

  it('lets Twitch users on a team sign in without the allowlist', async () => {
    const teams = fakeTeams({[`${TWITCH.issuer}#67890`]: [MODERATORS]});
    const trigger = preTokenGeneration(allowlist, () => teams);
    const event = await trigger(preTokenGenerationEvent('Twitch_67890'));
    expect(
      event.response.claimsAndScopeOverrideDetails?.accessTokenGeneration,
    ).toEqual({
      claimsToAddOrOverride: {idp_iss: TWITCH.issuer, idp_sub: '67890'},
    });
  });

  it('refuses Twitch users not on the allowlist if teams are unreadable', async () => {
    const trigger = preTokenGeneration(allowlist, () => ({
      ...fakeTeams({}),
      teamsOf: async () => {
        throw new Error('DynamoDB is down');
      },
    }));
    await expect(
      trigger(preTokenGenerationEvent('Twitch_67890')),
    ).rejects.toThrow(DENIED_MESSAGE);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('teams unreadable'),
    );
  });

  it('gives Google (Workspace) users tokens for the MCP server', async () => {
    const trigger = preTokenGeneration(allowlist, noTeams);
    const event = await trigger(
      preTokenGenerationEvent('Google_999', ['openid', MCP_SCOPE]),
    );
    expect(
      event.response.claimsAndScopeOverrideDetails?.accessTokenGeneration,
    ).toEqual({
      claimsToAddOrOverride: {idp_iss: GOOGLE.issuer, idp_sub: '999'},
    });
  });

  it('refuses MCP server tokens to Twitch users, even on a team', async () => {
    const teams = fakeTeams({[`${TWITCH.issuer}#12345`]: [MODERATORS]});
    const trigger = preTokenGeneration(allowlist, () => teams);
    await expect(
      trigger(preTokenGenerationEvent('Twitch_12345', ['openid', MCP_SCOPE])),
    ).rejects.toThrow(DENIED_MESSAGE);
  });

  it('refuses local users', async () => {
    const trigger = preTokenGeneration(allowlist, noTeams);
    await expect(trigger(preTokenGenerationEvent('someone'))).rejects.toThrow(
      DENIED_MESSAGE,
    );
  });

  describe('team scopes', () => {
    const members = {
      [`${GOOGLE.issuer}#999`]: [WORKSPACE, {id: 'not-a-uuid', name: 'Bad'}],
      [`${TWITCH.issuer}#67890`]: [MODERATORS],
    };

    it('adds a scope per team, and the names to the ID token', async () => {
      const trigger = preTokenGeneration(allowlist, () => fakeTeams(members));
      const event = await trigger(
        preTokenGenerationEvent('Twitch_67890', ['openid', READ, WRITE]),
      );
      const claims = {idp_iss: TWITCH.issuer, idp_sub: '67890'};
      expect(event.response).toEqual({
        claimsAndScopeOverrideDetails: {
          idTokenGeneration: {
            claimsToAddOrOverride: {...claims, helios_teams: [MODERATORS]},
          },
          accessTokenGeneration: {
            claimsToAddOrOverride: claims,
            scopesToAdd: [`${HELIOS_CONTROL_URL}/team/${MODERATORS.id}`],
          },
        },
      });
    });

    it('never adds a scope for an ID that is not a team ID', async () => {
      const trigger = preTokenGeneration(allowlist, () => fakeTeams(members));
      const event = await trigger(
        preTokenGenerationEvent('Google_999', ['openid', READ]),
      );
      expect(
        event.response.claimsAndScopeOverrideDetails?.accessTokenGeneration
          ?.scopesToAdd,
      ).toEqual([`${HELIOS_CONTROL_URL}/team/${WORKSPACE.id}`]);
    });

    it('passes who the user is to the teams', async () => {
      const teams = fakeTeams(members);
      const trigger = preTokenGeneration(allowlist, () => teams);
      const event = preTokenGenerationEvent('Google_999', [READ]);
      event.request.userAttributes['email'] = 'me@kenley.tv';
      event.request.userAttributes['email_verified'] = 'true';
      await trigger(event);
      expect(teams.asked).toEqual([
        {
          issuer: GOOGLE.issuer,
          sub: '999',
          email: 'me@kenley.tv',
          emailVerified: true,
        },
      ]);
    });

    it('adds no team scopes to tokens for other APIs', async () => {
      const teams = fakeTeams(members);
      const trigger = preTokenGeneration(allowlist, () => teams);
      const event = await trigger(
        preTokenGenerationEvent('Google_999', ['openid', MCP_SCOPE]),
      );
      expect(
        event.response.claimsAndScopeOverrideDetails?.accessTokenGeneration,
      ).not.toHaveProperty('scopesToAdd');
      // Google users needn't be on a team to sign in.
      expect(teams.asked).toEqual([]);
    });

    it.each<[string, TeamScopes, boolean]>([
      ['off', {mode: 'off', canary: [`${GOOGLE.issuer}#999`]}, false],
      [
        'canary, listed',
        {mode: 'canary', canary: [`${GOOGLE.issuer}#999`]},
        true,
      ],
      [
        'canary, not listed',
        {mode: 'canary', canary: [`${TWITCH.issuer}#1`]},
        false,
      ],
      ['on', {mode: 'on', canary: []}, true],
    ])('follows the team scopes setting (%s)', async (_, scopes, added) => {
      const trigger = preTokenGeneration(allowlist, () =>
        fakeTeams(members, scopes),
      );
      const event = await trigger(
        preTokenGenerationEvent('Google_999', [READ]),
      );
      const details = event.response.claimsAndScopeOverrideDetails;
      expect(details?.accessTokenGeneration?.scopesToAdd !== undefined).toBe(
        added,
      );
      expect(
        details?.idTokenGeneration?.claimsToAddOrOverride?.['helios_teams'] !==
          undefined,
      ).toBe(added);
    });

    it('treats an unreadable setting as off', async () => {
      const trigger = preTokenGeneration(allowlist, () => ({
        ...fakeTeams(members),
        teamScopes: async () => {
          throw new Error('DynamoDB is down');
        },
      }));
      const event = await trigger(
        preTokenGenerationEvent('Google_999', [READ]),
      );
      expect(
        event.response.claimsAndScopeOverrideDetails?.accessTokenGeneration,
      ).not.toHaveProperty('scopesToAdd');
    });

    it('issues tokens without teams if teams are unreadable', async () => {
      const trigger = preTokenGeneration(allowlist, () => ({
        ...fakeTeams(members),
        teamsOf: async () => {
          throw new Error('DynamoDB is down');
        },
      }));
      const event = await trigger(
        preTokenGenerationEvent('Google_999', [READ]),
      );
      expect(
        event.response.claimsAndScopeOverrideDetails?.accessTokenGeneration
          ?.scopesToAdd,
      ).toEqual([]);
    });

    it('reads the teams once per token', async () => {
      const teams = fakeTeams(members);
      const trigger = preTokenGeneration(allowlist, () => teams);
      await trigger(preTokenGenerationEvent('Twitch_67890', [READ]));
      expect(teams.asked).toHaveLength(1);
    });
  });
});
