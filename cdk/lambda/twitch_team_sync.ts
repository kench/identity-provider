/**
 * @fileoverview The Twitch team sync: run hourly, it copies the members of
 * every Twitch team that an enabled `twitchTeam` rule names into the teams
 * table (LLD 16, section 7.2), with an app access token (no user or
 * broadcaster consent).
 *
 * Each run writes a team's members with a new `generation`, then records the
 * sync (`syncedAt`, `generation`) in the source's `META`, then deletes the
 * rows of older generations. Readers count only rows of the recorded
 * generation, and only while `syncedAt` is fresh, so a failed run leaves the
 * team to age out rather than keep stale members.
 */

import {
  BatchWriteItemCommand,
  DynamoDBClient,
  PutItemCommand,
  QueryCommand,
} from '@aws-sdk/client-dynamodb';
import type {
  BatchWriteItemCommandOutput,
  WriteRequest,
} from '@aws-sdk/client-dynamodb';
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';

import {twitchTeamsIn} from './rules';
import {TWITCH} from './sign_in_providers';
import {META, twitchTeamSourceKey, twitchUserKey, userKey} from './teams_items';
import {loadRules} from './teams_store';
import type {Dynamo, Item} from './teams_store';
import {appAccessToken, teamMembers} from './twitch';
import type {Fetch} from './twitch';

/** The environment variable naming the Twitch app's secret. */
export const TWITCH_SECRET_ENV = 'TWITCH_OAUTH_SECRET';

/** The Twitch app's credentials. */
export interface TwitchApp {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** What the sync needs. */
export interface SyncDependencies {
  readonly client: Dynamo;
  readonly tableName: string;
  readonly twitchApp: () => Promise<TwitchApp>;
  readonly fetch: Fetch;
  readonly now?: () => number;
}

/** The sync, with what it needs. */
export function twitchTeamSync(deps: SyncDependencies) {
  const now = deps.now ?? Date.now;
  return async (): Promise<void> => {
    const rules = await loadRules(deps.client, deps.tableName);
    const teamIds = [
      ...new Set(rules.flatMap(({rule}) => twitchTeamsIn(rule))),
    ];
    if (teamIds.length === 0) {
      return;
    }
    const app = await deps.twitchApp();
    const appToken = await appAccessToken(
      deps.fetch,
      app.clientId,
      app.clientSecret,
    );
    const failed: string[] = [];
    for (const teamId of teamIds) {
      try {
        const members = await teamMembers(deps.fetch, {
          appToken,
          clientId: app.clientId,
          teamId,
        });
        if (members === undefined) {
          throw new Error('no such Twitch team');
        }
        await store(deps, teamId, members, now());
        console.log(
          JSON.stringify({
            message: 'Twitch team synced',
            team: teamId,
            members: members.size,
          }),
        );
      } catch (error) {
        failed.push(teamId);
        console.error(
          JSON.stringify({
            message: 'Twitch team not synced',
            team: teamId,
            error: String(error),
          }),
        );
      }
    }
    if (failed.length > 0) {
      throw new Error(`Twitch teams not synced: ${failed.join(', ')}`);
    }
  };
}

async function store(
  deps: SyncDependencies,
  teamId: string,
  members: Set<string>,
  generation: number,
): Promise<void> {
  const pk = twitchTeamSourceKey(teamId);
  await batchWrite(
    deps,
    [...members].map(userId => ({
      PutRequest: {
        Item: {
          pk: {S: pk},
          sk: {S: twitchUserKey(userId)},
          gsi1pk: {S: userKey(TWITCH.issuer, userId)},
          gsi1sk: {S: pk},
          generation: {N: String(generation)},
        },
      },
    })),
  );
  await deps.client.send(
    new PutItemCommand({
      TableName: deps.tableName,
      Item: {
        pk: {S: pk},
        sk: {S: META},
        syncedAt: {N: String(generation)},
        generation: {N: String(generation)},
        count: {N: String(members.size)},
        status: {S: 'synced'},
      },
    }),
  );
  const stale: Item[] = [];
  let start: Item | undefined;
  do {
    const page = await deps.client.send(
      new QueryCommand({
        TableName: deps.tableName,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :user)',
        FilterExpression: 'generation <> :generation',
        ExpressionAttributeValues: {
          ':pk': {S: pk},
          ':user': {S: 'TWITCH#'},
          ':generation': {N: String(generation)},
        },
        ProjectionExpression: 'pk, sk',
        ExclusiveStartKey: start,
      }),
    );
    stale.push(...(page.Items ?? []));
    start = page.LastEvaluatedKey;
  } while (start);
  await batchWrite(
    deps,
    stale.map(item => ({
      DeleteRequest: {Key: {pk: item['pk'], sk: item['sk']}},
    })),
  );
}

async function batchWrite(
  deps: SyncDependencies,
  requests: WriteRequest[],
): Promise<void> {
  for (let i = 0; i < requests.length; i += 25) {
    let pending: WriteRequest[] | undefined = requests.slice(i, i + 25);
    for (let attempt = 0; pending && pending.length > 0; attempt++) {
      if (attempt === 5) {
        throw new Error('DynamoDB left writes unprocessed');
      }
      const result: BatchWriteItemCommandOutput = await deps.client.send(
        new BatchWriteItemCommand({
          RequestItems: {[deps.tableName]: pending},
        }),
      );
      pending = result.UnprocessedItems?.[deps.tableName];
    }
  }
}

/** Where the secret loader reads from. */
export type Secrets = Pick<SecretsManagerClient, 'send'>;

/**
 * The Twitch app's credentials from the Secrets Manager secret named by
 * `TWITCH_OAUTH_SECRET`, read once. A failed read isn't kept, so the next
 * run tries again.
 */
export function secretTwitchApp(
  secrets: Secrets = new SecretsManagerClient({}),
): () => Promise<TwitchApp> {
  let app: Promise<TwitchApp> | undefined;
  return () => {
    app ??= (async () => {
      const secretId = process.env[TWITCH_SECRET_ENV];
      if (!secretId) {
        throw new Error(`${TWITCH_SECRET_ENV} isn't set`);
      }
      const result = await secrets.send(
        new GetSecretValueCommand({SecretId: secretId}),
      );
      const value = JSON.parse(
        result.SecretString ?? '{}',
      ) as Partial<TwitchApp>;
      if (!value.clientId || !value.clientSecret) {
        throw new Error('the Twitch secret has no clientId or clientSecret');
      }
      return {clientId: value.clientId, clientSecret: value.clientSecret};
    })().catch(error => {
      app = undefined;
      throw error;
    });
    return app;
  };
}

/** The deployed sync. */
export const handler = twitchTeamSync({
  client: new DynamoDBClient({}),
  tableName: process.env['TEAMS_TABLE'] ?? '',
  twitchApp: secretTwitchApp(),
  fetch: (url, init) => fetch(url, init),
});
