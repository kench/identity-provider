import {GOOGLE, TWITCH} from '../lambda/sign_in_providers';
import {isTeamId} from '../lambda/team_ids';
import {TeamsAdmin, splitUser} from '../scripts/teams_admin';
import {run} from '../scripts/teams';

import {FakeDynamo, s} from './fake_dynamo';

const TABLE = 'identity-provider-teams';
const NOW = Date.UTC(2026, 11, 30);

describe('TeamsAdmin', () => {
  let dynamo: FakeDynamo;
  let admin: TeamsAdmin;

  beforeEach(() => {
    dynamo = new FakeDynamo();
    admin = new TeamsAdmin(dynamo.client, TABLE, () => NOW);
  });

  it('creates a team with a UUIDv7 and claims its name', async () => {
    const id = await admin.create('  Kenley Workspace ', 'Everyone in it');
    expect(isTeamId(id)).toBe(true);
    expect(id[14]).toBe('7');
    expect(dynamo.get(`TEAM#${id}`, 'META')).toEqual({
      pk: s(`TEAM#${id}`),
      sk: s('META'),
      friendlyName: s('Kenley Workspace'),
      description: s('Everyone in it'),
      status: s('active'),
      createdAt: s('2026-12-30T00:00:00.000Z'),
    });
    expect(dynamo.get('TEAMNAME#kenley workspace', 'NAME')).toEqual({
      pk: s('TEAMNAME#kenley workspace'),
      sk: s('NAME'),
      team: s(id),
    });
  });

  it('keeps friendly names unique, whatever their case', async () => {
    await admin.create('SOBA');
    await expect(admin.create('soba')).rejects.toThrow('conditional');
  });

  it.each(['', '   ', 'x'.repeat(65)])('refuses the name %j', async name => {
    await expect(admin.create(name)).rejects.toThrow('1 to 64 characters');
  });

  it('renames a team, moving its name claim', async () => {
    const id = await admin.create('Mods');
    await admin.rename(id, 'Channel moderators');
    expect(dynamo.get(`TEAM#${id}`, 'META')?.['friendlyName']).toEqual(
      s('Channel moderators'),
    );
    expect(dynamo.get('TEAMNAME#mods', 'NAME')).toBeUndefined();
    expect(dynamo.get('TEAMNAME#channel moderators', 'NAME')).toBeDefined();
    // The old name is free again.
    await admin.create('Mods');
  });

  it('changes only the case of a name in place', async () => {
    const id = await admin.create('soba');
    await admin.rename(id, 'SOBA');
    expect(dynamo.get(`TEAM#${id}`, 'META')?.['friendlyName']).toEqual(
      s('SOBA'),
    );
    expect(dynamo.get('TEAMNAME#soba', 'NAME')?.['team']).toEqual(s(id));
  });

  it('refuses to rename to a name in use', async () => {
    const id = await admin.create('A');
    await admin.create('B');
    await expect(admin.rename(id, 'b')).rejects.toThrow('conditional');
  });

  it('disables and re-enables a team', async () => {
    const id = await admin.create('A');
    await admin.setStatus(id, 'disabled');
    expect(dynamo.get(`TEAM#${id}`, 'META')?.['status']).toEqual(s('disabled'));
    await admin.setStatus(id, 'active');
    expect(dynamo.get(`TEAM#${id}`, 'META')?.['status']).toEqual(s('active'));
  });

  it('refuses to change a team that does not exist', async () => {
    const missing = '0194a3b2-7c1d-7e2f-8a3b-4c5d6e7f8a9b';
    await expect(admin.setStatus(missing, 'disabled')).rejects.toThrow(
      'conditional',
    );
    await expect(
      admin.addRule(missing, '{"twitchTeam": "3685"}'),
    ).rejects.toThrow(`no team ${missing}`);
    await expect(admin.addMember('not-an-id', 'a#b')).rejects.toThrow(
      'not a team ID',
    );
  });

  it('adds and removes rules, storing them as parsed', async () => {
    const id = await admin.create('SOBA');
    const ruleId = await admin.addRule(id, '{"twitchTeam": "3685"}');
    expect(dynamo.get(`TEAM#${id}`, `RULE#${ruleId}`)).toMatchObject({
      rule: s('{"twitchTeam":"3685"}'),
      enabled: {BOOL: true},
      gsi2pk: s('RULES'),
      gsi2sk: s(`TEAM#${id}#RULE#${ruleId}`),
    });
    await admin.removeRule(id, ruleId);
    expect(dynamo.get(`TEAM#${id}`, `RULE#${ruleId}`)).toBeUndefined();
  });

  it('refuses rules outside the grammar', async () => {
    const id = await admin.create('SOBA');
    await expect(admin.addRule(id, '{"twitchTeam": "soba"}')).rejects.toThrow(
      'numeric Twitch ID',
    );
    await expect(admin.addRule(id, 'not json')).rejects.toThrow(SyntaxError);
  });

  it('adds and removes explicit members', async () => {
    const id = await admin.create('A');
    await admin.addMember(id, `${TWITCH.issuer}#111`);
    const key = `MEMBER#${TWITCH.issuer}#111`;
    expect(dynamo.get(`TEAM#${id}`, key)).toMatchObject({
      gsi1pk: s(`USER#${TWITCH.issuer}#111`),
      gsi1sk: s(`TEAM#${id}`),
    });
    await admin.removeMember(id, `${TWITCH.issuer}#111`);
    expect(dynamo.get(`TEAM#${id}`, key)).toBeUndefined();
  });

  it('sets the team scopes setting', async () => {
    await admin.setTeamScopes({mode: 'canary', canary: [`${GOOGLE.issuer}#9`]});
    expect(dynamo.get('CONFIG', 'TEAM_SCOPES')).toEqual({
      pk: s('CONFIG'),
      sk: s('TEAM_SCOPES'),
      mode: s('canary'),
      canary: {L: [s(`${GOOGLE.issuer}#9`)]},
    });
    await expect(
      admin.setTeamScopes({mode: 'all' as 'on', canary: []}),
    ).rejects.toThrow('off, canary or on');
    await expect(
      admin.setTeamScopes({mode: 'canary', canary: ['nobody']}),
    ).rejects.toThrow('users are');
  });

  it('lists teams, in key order, every page', async () => {
    const id = await admin.create('A');
    await admin.addRule(id, '{"twitchTeam": "3685"}');
    await admin.setTeamScopes({mode: 'on', canary: []});
    dynamo.pageSize = 1;
    const items = await admin.list();
    expect(items.map(item => item['pk'].S)).toEqual([
      `TEAM#${id}`,
      `TEAM#${id}`,
    ]);
    expect(items[0]['sk'].S).toBe('META');
  });
});

describe('splitUser', () => {
  it('splits at the last #', () => {
    expect(splitUser('https://id.twitch.tv/oauth2#123')).toEqual([
      'https://id.twitch.tv/oauth2',
      '123',
    ]);
  });

  it.each(['nobody', '#123', 'iss#'])('refuses %j', user => {
    expect(() => splitUser(user)).toThrow('users are <iss>#<sub>');
  });
});

describe('teams command', () => {
  let dynamo: FakeDynamo;
  let lines: string[];
  const teams = (...argv: string[]) =>
    run(argv, new TeamsAdmin(dynamo.client, TABLE, () => NOW), line =>
      lines.push(line),
    );

  beforeEach(() => {
    dynamo = new FakeDynamo();
    lines = [];
  });

  it('runs each command', async () => {
    await teams('create', '--name', 'SOBA', '--description', 'Team soba');
    const id = lines[0];
    expect(isTeamId(id)).toBe(true);
    await teams('add-rule', '--team', id, '--rule', '{"twitchTeam": "3685"}');
    const ruleId = lines[1];
    await teams('add-member', '--team', id, '--user', `${TWITCH.issuer}#1`);
    await teams('rename', '--team', id, '--name', 'Soba');
    await teams('disable', '--team', id);
    await teams(
      'team-scopes',
      '--mode',
      'canary',
      '--canary',
      'a#1',
      '--canary',
      'b#2',
    );
    lines = [];
    await teams('list');
    expect(lines).toEqual([
      `TEAM#${id}\tMEMBER#${TWITCH.issuer}#1`,
      `TEAM#${id}\tMETA\tSoba\tdisabled`,
      `TEAM#${id}\tRULE#${ruleId}\t{"twitchTeam":"3685"}`,
    ]);
    expect(dynamo.get('CONFIG', 'TEAM_SCOPES')?.['canary']).toEqual({
      L: [s('a#1'), s('b#2')],
    });
    await teams('enable', '--team', id);
    await teams('remove-member', '--team', id, '--user', `${TWITCH.issuer}#1`);
    await teams('remove-rule', '--team', id, '--rule-id', ruleId);
    await teams('team-scopes', '--mode', 'off');
    lines = [];
    await teams('list');
    expect(lines).toEqual([`TEAM#${id}\tMETA\tSoba\tactive`]);
  });

  it('explains a missing option or command', async () => {
    await expect(teams('create')).rejects.toThrow('--name is required');
    await expect(teams('nope')).rejects.toThrow('Usage:');
    await expect(teams()).rejects.toThrow('Usage:');
  });
});
