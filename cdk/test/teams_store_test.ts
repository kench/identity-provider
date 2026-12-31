import {GOOGLE, TWITCH} from '../lambda/sign_in_providers';
import {MAX_FACT_AGE_MS, TEAM_SCOPES_OFF} from '../lambda/teams_items';
import {CACHE_MS, TableTeams, parseTeamScopes} from '../lambda/teams_store';
import type {User} from '../lambda/teams_store';
import {TeamsAdmin} from '../scripts/teams_admin';

import {FakeDynamo, n, s} from './fake_dynamo';

const TABLE = 'identity-provider-teams';
const NOW = 1_800_000_000_000;

const google: User = {
  issuer: GOOGLE.issuer,
  sub: '999',
  email: 'me@kenley.tv',
  emailVerified: true,
};

function twitch(sub: string): User {
  return {issuer: TWITCH.issuer, sub, emailVerified: false};
}

/** The P0 teams, made the way the admin script makes them. */
async function p0(dynamo: FakeDynamo) {
  const ids = [
    '0194a3b2-7c1d-7e2f-8a3b-000000000001',
    '0194a3b2-7c1d-7e2f-8a3b-000000000002',
    '0194a3b2-7c1d-7e2f-8a3b-000000000003',
    'rule-1',
    'rule-2',
    'rule-3',
  ];
  const admin = new TeamsAdmin(
    dynamo.client,
    TABLE,
    () => NOW,
    () => ids.shift()!,
  );
  const workspace = await admin.create('Kenley Workspace');
  const moderators = await admin.create('Channel moderators');
  const soba = await admin.create('SOBA');
  const rule = (team: string, json: object) =>
    admin.addRule(team, JSON.stringify(json));
  await rule(workspace, {claim: 'idp_iss', eq: GOOGLE.issuer});
  await rule(moderators, {
    any: [
      {twitchModerator: '86052737', includeBroadcaster: true},
      {twitchModerator: '257682042', includeBroadcaster: true},
    ],
  });
  await rule(soba, {twitchTeam: '3685'});
  return {workspace, moderators, soba};
}

/** A Twitch team sync's items: its META and the members' rows. */
function sync(
  dynamo: FakeDynamo,
  team: string,
  users: string[],
  at: number,
  generation = at,
) {
  const pk = `SOURCE#twitch-team#${team}`;
  dynamo.put({
    pk: s(pk),
    sk: s('META'),
    syncedAt: n(at),
    generation: n(generation),
  });
  for (const user of users) {
    dynamo.put({
      pk: s(pk),
      sk: s(`TWITCH#${user}`),
      gsi1pk: s(`USER#${TWITCH.issuer}#${user}`),
      gsi1sk: s(pk),
      generation: n(at),
    });
  }
}

describe('TableTeams', () => {
  let dynamo: FakeDynamo;
  let now: number;
  let teams: TableTeams;

  beforeEach(() => {
    dynamo = new FakeDynamo();
    now = NOW;
    teams = new TableTeams(dynamo.client, TABLE, () => now);
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('puts Google users in Kenley Workspace', async () => {
    const {workspace} = await p0(dynamo);
    expect(await teams.teamsOf(google)).toEqual([
      {id: workspace, name: 'Kenley Workspace'},
    ]);
  });

  it('puts the broadcasters in Channel moderators', async () => {
    const {moderators} = await p0(dynamo);
    for (const sub of ['86052737', '257682042']) {
      expect(await teams.teamsOf(twitch(sub))).toEqual([
        {id: moderators, name: 'Channel moderators'},
      ]);
    }
  });

  it('puts moderators in Channel moderators while the check is fresh', async () => {
    const {moderators} = await p0(dynamo);
    await teams.putModeratedChannels('111', ['257682042']);
    expect(await teams.teamsOf(twitch('111'))).toEqual([
      {id: moderators, name: 'Channel moderators'},
    ]);
    now += MAX_FACT_AGE_MS + 1;
    expect(await teams.teamsOf(twitch('111'))).toEqual([]);
  });

  it('stores moderated channels with when they were checked', async () => {
    await teams.putModeratedChannels('111', ['2', '1']);
    expect(dynamo.get(`USER#${TWITCH.issuer}#111`, 'TWITCH#MODERATED')).toEqual(
      {
        pk: s(`USER#${TWITCH.issuer}#111`),
        sk: s('TWITCH#MODERATED'),
        gsi1pk: s(`USER#${TWITCH.issuer}#111`),
        gsi1sk: s('TWITCH#MODERATED'),
        channels: {L: [s('1'), s('2')]},
        checkedAt: n(NOW),
      },
    );
  });

  it('puts Twitch team members in SOBA while the sync is fresh', async () => {
    const {soba} = await p0(dynamo);
    sync(dynamo, '3685', ['222'], NOW);
    expect(await teams.teamsOf(twitch('222'))).toEqual([
      {id: soba, name: 'SOBA'},
    ]);
    now += MAX_FACT_AGE_MS + 1;
    expect(await teams.teamsOf(twitch('222'))).toEqual([]);
  });

  it("ignores a Twitch team's rows from an older sync", async () => {
    await p0(dynamo);
    // Rows written by an older run, not yet deleted.
    sync(dynamo, '3685', ['222'], NOW - 1000, NOW);
    expect(await teams.teamsOf(twitch('222'))).toEqual([]);
  });

  it('counts explicit members, and leaves out disabled teams', async () => {
    const {soba, moderators} = await p0(dynamo);
    const admin = new TeamsAdmin(dynamo.client, TABLE, () => NOW);
    await admin.addMember(soba, `${TWITCH.issuer}#333`);
    await admin.addMember(moderators, `${TWITCH.issuer}#333`);
    await admin.setStatus(moderators, 'disabled');
    expect(await teams.teamsOf(twitch('333'))).toEqual([
      {id: soba, name: 'SOBA'},
    ]);
  });

  it('returns teams in ID order, and none for strangers', async () => {
    const {workspace, soba} = await p0(dynamo);
    const admin = new TeamsAdmin(dynamo.client, TABLE, () => NOW);
    await admin.addMember(soba, `${GOOGLE.issuer}#999`);
    expect((await teams.teamsOf(google)).map(team => team.id)).toEqual([
      workspace,
      soba,
    ]);
    expect(await teams.teamsOf(twitch('444'))).toEqual([]);
  });

  it('skips rules that no longer parse', async () => {
    const {workspace} = await p0(dynamo);
    dynamo.put({
      pk: s(`TEAM#${workspace}`),
      sk: s('RULE#bad'),
      rule: s('{"twitchTeam": "soba"}'),
      gsi2pk: s('RULES'),
      gsi2sk: s('bad'),
    });
    expect(await teams.teamsOf(google)).toHaveLength(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('invalid rule skipped'),
    );
  });

  it('reads every page of queries', async () => {
    const {soba} = await p0(dynamo);
    const admin = new TeamsAdmin(dynamo.client, TABLE, () => NOW);
    await admin.addMember(soba, `${TWITCH.issuer}#555`);
    sync(dynamo, '3685', ['555'], NOW);
    await teams.putModeratedChannels('555', ['86052737']);
    dynamo.pageSize = 1;
    expect((await teams.teamsOf(twitch('555'))).length).toBe(2);
  });

  it('retries keys DynamoDB leaves unprocessed, a few times', async () => {
    await p0(dynamo);
    dynamo.unprocessedNext = 1;
    expect(await teams.teamsOf(google)).toHaveLength(1);
    dynamo.unprocessedNext = 3;
    await expect(teams.teamsOf(google)).rejects.toThrow('unprocessed');
  });

  it('caches rules and the team scopes setting for a minute', async () => {
    await p0(dynamo);
    await new TeamsAdmin(dynamo.client, TABLE).setTeamScopes({
      mode: 'on',
      canary: [],
    });
    await teams.teamsOf(google);
    await teams.teamScopes();
    await teams.teamsOf(google);
    await teams.teamScopes();
    const count = (name: string, index?: string) =>
      dynamo.calls.filter(
        call =>
          call.name === name &&
          (index === undefined || call.input.IndexName === index),
      ).length;
    expect(count('QueryCommand', 'gsi2')).toBe(1);
    expect(count('GetItemCommand')).toBe(1);
    now += CACHE_MS;
    await teams.teamsOf(google);
    await teams.teamScopes();
    expect(count('QueryCommand', 'gsi2')).toBe(2);
    expect(count('GetItemCommand')).toBe(2);
  });

  it('reads the team scopes setting, off when missing', async () => {
    expect(await teams.teamScopes()).toEqual(TEAM_SCOPES_OFF);
    now += CACHE_MS;
    await new TeamsAdmin(dynamo.client, TABLE).setTeamScopes({
      mode: 'canary',
      canary: [`${GOOGLE.issuer}#999`],
    });
    expect(await teams.teamScopes()).toEqual({
      mode: 'canary',
      canary: [`${GOOGLE.issuer}#999`],
    });
  });

  it('lists the channels moderator rules name', async () => {
    await p0(dynamo);
    expect(await teams.ruleChannels()).toEqual(
      new Set(['86052737', '257682042']),
    );
  });
});

describe('parseTeamScopes', () => {
  it('treats a missing or unknown mode as off', () => {
    expect(parseTeamScopes(undefined)).toEqual(TEAM_SCOPES_OFF);
    expect(parseTeamScopes({mode: s('everyone')})).toEqual(TEAM_SCOPES_OFF);
  });

  it('defaults the canary list to empty', () => {
    expect(parseTeamScopes({mode: s('on')})).toEqual({mode: 'on', canary: []});
  });
});
