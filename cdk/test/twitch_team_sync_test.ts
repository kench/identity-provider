import {TWITCH} from '../lambda/sign_in_providers';
import {TableTeams} from '../lambda/teams_store';
import {
  TWITCH_SECRET_ENV,
  secretTwitchApp,
  twitchTeamSync,
} from '../lambda/twitch_team_sync';
import type {Secrets} from '../lambda/twitch_team_sync';
import {TeamsAdmin} from '../scripts/teams_admin';

import {FakeDynamo, n, s} from './fake_dynamo';
import {fakeTwitch} from './fake_twitch';

const TABLE = 'identity-provider-teams';
const SOURCE = 'SOURCE#twitch-team#3685';
const app = async () => ({clientId: 'client', clientSecret: 'secret'});

function twitchWith(teams: Record<string, string[] | undefined>) {
  return fakeTwitch({
    '/oauth2/token': () => ({body: {access_token: 'app-token'}}),
    '/helix/teams': url => {
      const users = teams[url.searchParams.get('id')!];
      return users === undefined
        ? {body: {data: []}}
        : {body: {data: [{users: users.map(user_id => ({user_id}))}]}};
    },
  });
}

async function withSobaRule(dynamo: FakeDynamo): Promise<string> {
  const admin = new TeamsAdmin(dynamo.client, TABLE);
  const soba = await admin.create('SOBA');
  await admin.addRule(soba, '{"twitchTeam": "3685"}');
  return soba;
}

function members(dynamo: FakeDynamo): string[] {
  return [...dynamo.items.values()]
    .filter(item => item['pk'].S === SOURCE && item['sk'].S !== 'META')
    .map(item => item['sk'].S!)
    .sort();
}

describe('Twitch team sync', () => {
  let dynamo: FakeDynamo;
  let now: number;

  beforeEach(() => {
    dynamo = new FakeDynamo();
    now = 1_800_000_000_000;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  const sync = (twitch: ReturnType<typeof fakeTwitch>) =>
    twitchTeamSync({
      client: dynamo.client,
      tableName: TABLE,
      twitchApp: app,
      fetch: twitch,
      now: () => now,
    })();

  it('copies the members of each rule-named team, for the teams to read', async () => {
    const soba = await withSobaRule(dynamo);
    const twitch = twitchWith({'3685': ['1', '2']});
    await sync(twitch);
    expect(members(dynamo)).toEqual(['TWITCH#1', 'TWITCH#2']);
    expect(dynamo.get(SOURCE, 'META')).toEqual({
      pk: s(SOURCE),
      sk: s('META'),
      syncedAt: n(now),
      generation: n(now),
      count: n(2),
      status: s('synced'),
    });
    expect(dynamo.get(SOURCE, 'TWITCH#1')).toEqual({
      pk: s(SOURCE),
      sk: s('TWITCH#1'),
      gsi1pk: s(`USER#${TWITCH.issuer}#1`),
      gsi1sk: s(SOURCE),
      generation: n(now),
    });
    expect(twitch.requests[1].init.headers).toEqual({
      Authorization: 'Bearer app-token',
      'Client-Id': 'client',
    });
    const teams = new TableTeams(dynamo.client, TABLE, () => now);
    expect(
      await teams.teamsOf({
        issuer: TWITCH.issuer,
        sub: '2',
        emailVerified: false,
      }),
    ).toEqual([{id: soba, name: 'SOBA'}]);
  });

  it('removes people who left the team', async () => {
    await withSobaRule(dynamo);
    await sync(twitchWith({'3685': ['1', '2']}));
    now += 3_600_000;
    dynamo.pageSize = 1;
    await sync(twitchWith({'3685': ['2', '3']}));
    expect(members(dynamo)).toEqual(['TWITCH#2', 'TWITCH#3']);
    expect(dynamo.get(SOURCE, 'META')?.['count']).toEqual(n(2));
  });

  it('writes large teams in batches of 25', async () => {
    await withSobaRule(dynamo);
    const users = Array.from({length: 60}, (_, i) => String(i));
    dynamo.unprocessedNext = 1;
    await sync(twitchWith({'3685': users}));
    expect(members(dynamo)).toHaveLength(60);
    const writes = dynamo.calls.filter(
      call => call.name === 'BatchWriteItemCommand',
    );
    // 3 batches, one of them retried once.
    expect(writes).toHaveLength(4);
  });

  it('gives up on writes DynamoDB keeps leaving unprocessed', async () => {
    await withSobaRule(dynamo);
    dynamo.unprocessedNext = 5;
    await expect(sync(twitchWith({'3685': ['1']}))).rejects.toThrow(
      'Twitch teams not synced: 3685',
    );
    expect(dynamo.get(SOURCE, 'META')).toBeUndefined();
  });

  it('does nothing when no rule names a Twitch team', async () => {
    const twitch = twitchWith({});
    await sync(twitch);
    expect(twitch.requests).toEqual([]);
  });

  it('fails, leaving the team to age out, when Twitch has no such team', async () => {
    await withSobaRule(dynamo);
    await sync(twitchWith({'3685': ['1']}));
    const before = dynamo.get(SOURCE, 'META');
    now += 3_600_000;
    await expect(sync(twitchWith({}))).rejects.toThrow(
      'Twitch teams not synced: 3685',
    );
    expect(dynamo.get(SOURCE, 'META')).toEqual(before);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('no such Twitch team'),
    );
  });
});

describe('secretTwitchApp', () => {
  afterEach(() => {
    delete process.env[TWITCH_SECRET_ENV];
  });

  function secrets(...answers: (string | undefined | Error)[]) {
    const asked: unknown[] = [];
    const client = {
      send: async (command: {input: unknown}) => {
        asked.push(command.input);
        const answer = answers.shift();
        if (answer instanceof Error) {
          throw answer;
        }
        return {SecretString: answer};
      },
    } as unknown as Secrets;
    return {client, asked};
  }

  it('reads the secret once', async () => {
    process.env[TWITCH_SECRET_ENV] = 'identity-provider/twitch-oauth';
    const {client, asked} = secrets('{"clientId":"c","clientSecret":"s"}');
    const app = secretTwitchApp(client);
    expect(await app()).toEqual({clientId: 'c', clientSecret: 's'});
    expect(await app()).toEqual({clientId: 'c', clientSecret: 's'});
    expect(asked).toEqual([{SecretId: 'identity-provider/twitch-oauth'}]);
  });

  it('tries again after a failed read', async () => {
    process.env[TWITCH_SECRET_ENV] = 'identity-provider/twitch-oauth';
    const {client, asked} = secrets(
      new Error('throttled'),
      '{"clientId":"c"}',
      undefined,
      '{"clientId":"c","clientSecret":"s"}',
    );
    const app = secretTwitchApp(client);
    await expect(app()).rejects.toThrow('throttled');
    await expect(app()).rejects.toThrow('no clientId or clientSecret');
    await expect(app()).rejects.toThrow('no clientId or clientSecret');
    expect(await app()).toEqual({clientId: 'c', clientSecret: 's'});
    expect(asked).toHaveLength(4);
  });

  it('fails without TWITCH_OAUTH_SECRET', async () => {
    await expect(secretTwitchApp(secrets().client)()).rejects.toThrow(
      "TWITCH_OAUTH_SECRET isn't set",
    );
  });
});
