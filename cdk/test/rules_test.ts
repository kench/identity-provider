import {
  RuleError,
  matches,
  moderatedChannelsIn,
  parseRule,
  twitchTeamsIn,
} from '../lambda/rules';
import type {Facts} from '../lambda/rules';
import {GOOGLE, TWITCH} from '../lambda/sign_in_providers';

function twitchUser(overrides: Partial<Facts> = {}): Facts {
  return {
    issuer: TWITCH.issuer,
    sub: '111',
    emailVerified: false,
    twitchTeams: new Set(),
    moderatedChannels: new Set(),
    ...overrides,
  };
}

const googleUser: Facts = {
  issuer: GOOGLE.issuer,
  sub: '999',
  email: 'me@kenley.tv',
  emailVerified: true,
  twitchTeams: new Set(['3685']),
  moderatedChannels: new Set(['86052737']),
};

/** The P0 rules (LLD 16). */
const KENLEY_WORKSPACE = {claim: 'idp_iss', eq: GOOGLE.issuer};
const CHANNEL_MODERATORS = {
  any: [
    {twitchModerator: '86052737', includeBroadcaster: true},
    {twitchModerator: '257682042', includeBroadcaster: true},
  ],
};
const SOBA = {twitchTeam: '3685'};

describe('parseRule', () => {
  it.each([
    KENLEY_WORKSPACE,
    CHANNEL_MODERATORS,
    SOBA,
    {all: [{claim: 'email', endsWith: '@kenley.tv'}, {not: SOBA}]},
    {claim: 'idp_sub', in: ['1', '2']},
    {user: [`${TWITCH.issuer}#111`]},
    {twitchModerator: '86052737'},
    {twitchModerator: '86052737', includeBroadcaster: false},
  ])('keeps %j as it is', rule => {
    expect(parseRule(rule)).toEqual(rule);
  });

  it.each([
    [null, 'not a rule'],
    [[], 'not a rule'],
    ['x', 'not a rule'],
    [{}, 'not a rule'],
    [{nope: 1}, 'not a rule'],
    [{any: []}, 'non-empty list'],
    [{all: 'x'}, 'non-empty list'],
    [{any: [SOBA], all: [SOBA]}, 'unexpected keys: any'],
    [{claim: 'name', eq: 'x'}, 'claim must be one of'],
    [{claim: 'email'}, 'exactly one of'],
    [{claim: 'email', eq: 'a', endsWith: 'b'}, 'exactly one of'],
    [{claim: 'email', eq: ''}, 'non-empty string'],
    [{claim: 'email', in: []}, 'non-empty list of strings'],
    [{claim: 'email', in: [1]}, 'non-empty string'],
    [{user: ['no-separator']}, 'users are'],
    [{user: ['iss#']}, 'users are'],
    [{twitchTeam: 3685}, 'numeric Twitch ID'],
    [{twitchTeam: 'soba'}, 'numeric Twitch ID'],
    [{twitchModerator: '1', includeBroadcaster: 'yes'}, 'true or false'],
    [{twitchModerator: '1', extra: true}, 'unexpected keys: extra'],
  ])('refuses %j', (rule, message) => {
    expect(() => parseRule(rule)).toThrow(RuleError);
    expect(() => parseRule(rule)).toThrow(message);
  });

  it('refuses rules nested too deep', () => {
    let rule: object = SOBA;
    for (let i = 0; i < 9; i++) {
      rule = {not: rule};
    }
    expect(() => parseRule(rule)).toThrow('at most 8 deep');
  });
});

describe('matches', () => {
  it('puts Google users, and only them, in Kenley Workspace', () => {
    const rule = parseRule(KENLEY_WORKSPACE);
    expect(matches(rule, googleUser)).toBe(true);
    expect(matches(rule, twitchUser())).toBe(false);
  });

  it('puts moderators and broadcasters of either channel in the team', () => {
    const rule = parseRule(CHANNEL_MODERATORS);
    expect(
      matches(rule, twitchUser({moderatedChannels: new Set(['257682042'])})),
    ).toBe(true);
    expect(matches(rule, twitchUser({sub: '86052737'}))).toBe(true);
    expect(matches(rule, twitchUser({sub: '257682042'}))).toBe(true);
    expect(
      matches(rule, twitchUser({moderatedChannels: new Set(['42'])})),
    ).toBe(false);
  });

  it('leaves broadcasters out unless the rule includes them', () => {
    const rule = parseRule({twitchModerator: '86052737'});
    expect(matches(rule, twitchUser({sub: '86052737'}))).toBe(false);
  });

  it('puts Twitch team members in SOBA', () => {
    const rule = parseRule(SOBA);
    expect(matches(rule, twitchUser({twitchTeams: new Set(['3685'])}))).toBe(
      true,
    );
    expect(matches(rule, twitchUser())).toBe(false);
  });

  it('never matches Twitch facts for users of another provider', () => {
    for (const rule of [CHANNEL_MODERATORS, SOBA]) {
      expect(matches(parseRule(rule), googleUser)).toBe(false);
    }
    expect(
      matches(parseRule({twitchModerator: '999', includeBroadcaster: true}), {
        ...googleUser,
        sub: '999',
      }),
    ).toBe(false);
  });

  it('compares claims, trusting only verified emails', () => {
    const domain = parseRule({claim: 'email', endsWith: '@kenley.tv'});
    expect(matches(domain, googleUser)).toBe(true);
    expect(matches(domain, {...googleUser, emailVerified: false})).toBe(false);
    expect(matches(domain, twitchUser())).toBe(false);
    expect(
      matches(parseRule({claim: 'idp_sub', in: ['999']}), googleUser),
    ).toBe(true);
    expect(matches(parseRule({claim: 'idp_sub', eq: '1'}), googleUser)).toBe(
      false,
    );
  });

  it('matches listed users', () => {
    const rule = parseRule({user: [`${TWITCH.issuer}#111`]});
    expect(matches(rule, twitchUser())).toBe(true);
    expect(matches(rule, twitchUser({sub: '222'}))).toBe(false);
  });

  it('combines rules with all, any and not', () => {
    const member = twitchUser({twitchTeams: new Set(['3685'])});
    expect(
      matches(parseRule({all: [SOBA, {not: KENLEY_WORKSPACE}]}), member),
    ).toBe(true);
    expect(matches(parseRule({all: [SOBA, KENLEY_WORKSPACE]}), member)).toBe(
      false,
    );
    expect(matches(parseRule({any: [KENLEY_WORKSPACE, SOBA]}), member)).toBe(
      true,
    );
  });
});

describe('the Twitch facts a rule needs', () => {
  const rule = parseRule({
    all: [CHANNEL_MODERATORS, {not: SOBA}, KENLEY_WORKSPACE],
  });

  it('lists the moderated channels', () => {
    expect(moderatedChannelsIn(rule)).toEqual(['86052737', '257682042']);
  });

  it('lists the Twitch teams', () => {
    expect(twitchTeamsIn(rule)).toEqual(['3685']);
  });
});
