/**
 * @fileoverview Reading and writing the teams table (layout in
 * `teams_items.ts`) for the sign-in triggers: a user's teams, the team scopes
 * setting, and the channels a Twitch user moderates.
 */

import {
  BatchGetItemCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
} from '@aws-sdk/client-dynamodb';
import type {
  AttributeValue,
  BatchGetItemCommandOutput,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';

import {matches, moderatedChannelsIn, parseRule} from './rules';
import type {Facts, Rule} from './rules';
import {TWITCH} from './sign_in_providers';
import {isTeamId} from './team_ids';
import {
  MAX_FACT_AGE_MS,
  META,
  MODERATED,
  RULES_INDEX,
  RULES_PARTITION,
  TEAM_SCOPES_KEY,
  TEAM_SCOPES_OFF,
  USER_INDEX,
  teamKey,
  userKey,
} from './teams_items';
import type {TeamScopes} from './teams_items';

/** The part of the DynamoDB client the store uses. */
export type Dynamo = Pick<DynamoDBClient, 'send'>;

/** A DynamoDB item. */
export type Item = Record<string, AttributeValue>;

/** A team a user is in. */
export interface Team {
  /** The team's ID, a UUID. */
  readonly id: string;
  /** Its friendly name, for display only. */
  readonly name: string;
}

/** A team's enabled rule. */
export interface TeamRule {
  readonly teamId: string;
  readonly rule: Rule;
}

/** Who a user is, as the pre token generation trigger knows them. */
export interface User {
  readonly issuer: string;
  readonly sub: string;
  readonly email?: string;
  readonly emailVerified: boolean;
}

/** What the sign-in triggers need from the teams table. */
export interface Teams {
  /** The active teams `user` is in, by explicit membership or by a rule. */
  teamsOf(user: User): Promise<Team[]>;
  /** Whether tokens get team scopes, and for whom. */
  teamScopes(): Promise<TeamScopes>;
  /** Every channel an enabled `twitchModerator` rule names. */
  ruleChannels(): Promise<Set<string>>;
  /** Records the channels (of those rules name) a Twitch user moderates. */
  putModeratedChannels(sub: string, channels: Iterable<string>): Promise<void>;
}

/** How long rules and the team scopes setting are cached. */
export const CACHE_MS = 60_000;

/** The teams table, read through DynamoDB. */
export class TableTeams implements Teams {
  private rulesCache?: {readonly at: number; readonly rules: TeamRule[]};
  private scopesCache?: {readonly at: number; readonly scopes: TeamScopes};

  constructor(
    private readonly client: Dynamo,
    private readonly tableName: string,
    private readonly now: () => number = Date.now,
  ) {}

  async teamsOf(user: User): Promise<Team[]> {
    const items = await this.userItems(user);
    const explicit = new Set<string>();
    const sourceRows = new Map<string, number>();
    let moderated: Item | undefined;
    for (const item of items) {
      const sk = str(item['gsi1sk']);
      if (sk.startsWith('TEAM#')) {
        explicit.add(sk.slice('TEAM#'.length));
      } else if (sk === MODERATED) {
        moderated = item;
      } else if (sk.startsWith('SOURCE#')) {
        sourceRows.set(sk, num(item['generation']));
      }
    }
    const facts: Facts = {
      ...user,
      twitchTeams: await this.freshTwitchTeams(sourceRows),
      moderatedChannels: this.freshModerated(moderated),
    };
    const candidates = new Set(explicit);
    for (const {teamId, rule} of await this.rules()) {
      if (matches(rule, facts)) {
        candidates.add(teamId);
      }
    }
    const metas = await this.batchGet(
      [...candidates].filter(isTeamId).map(id => ({pk: teamKey(id), sk: META})),
    );
    return metas
      .filter(item => str(item['status']) === 'active')
      .map(item => ({
        id: str(item['pk']).slice('TEAM#'.length),
        name: str(item['friendlyName']),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async teamScopes(): Promise<TeamScopes> {
    const now = this.now();
    if (this.scopesCache && now - this.scopesCache.at < CACHE_MS) {
      return this.scopesCache.scopes;
    }
    const result = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: keyOf(TEAM_SCOPES_KEY),
      }),
    );
    const scopes = parseTeamScopes(result.Item);
    this.scopesCache = {at: now, scopes};
    return scopes;
  }

  async ruleChannels(): Promise<Set<string>> {
    const channels = new Set<string>();
    for (const {rule} of await this.rules()) {
      for (const channel of moderatedChannelsIn(rule)) {
        channels.add(channel);
      }
    }
    return channels;
  }

  async putModeratedChannels(
    sub: string,
    channels: Iterable<string>,
  ): Promise<void> {
    const key = userKey(TWITCH.issuer, sub);
    await this.client.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: {
          pk: {S: key},
          sk: {S: MODERATED},
          gsi1pk: {S: key},
          gsi1sk: {S: MODERATED},
          channels: {L: [...channels].sort().map(c => ({S: c}))},
          checkedAt: {N: String(this.now())},
        },
      }),
    );
  }

  /** Every enabled rule that parses, cached for {@link CACHE_MS}. */
  async rules(): Promise<TeamRule[]> {
    const now = this.now();
    if (this.rulesCache && now - this.rulesCache.at < CACHE_MS) {
      return this.rulesCache.rules;
    }
    const rules = await loadRules(this.client, this.tableName);
    this.rulesCache = {at: now, rules};
    return rules;
  }

  private async userItems(user: User): Promise<Item[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: USER_INDEX,
          KeyConditionExpression: 'gsi1pk = :user',
          ExpressionAttributeValues: {
            ':user': {S: userKey(user.issuer, user.sub)},
          },
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start);
    return items;
  }

  /** The Twitch teams whose last sync is fresh and includes the user. */
  private async freshTwitchTeams(
    rows: Map<string, number>,
  ): Promise<Set<string>> {
    const metas = await this.batchGet(
      [...rows.keys()].map(pk => ({pk, sk: META})),
    );
    const now = this.now();
    const teams = new Set<string>();
    for (const meta of metas) {
      const pk = str(meta['pk']);
      if (
        now - num(meta['syncedAt']) <= MAX_FACT_AGE_MS &&
        // A row from an older sync, not yet deleted, doesn't count.
        rows.get(pk) === num(meta['generation'])
      ) {
        teams.add(pk.slice('SOURCE#twitch-team#'.length));
      }
    }
    return teams;
  }

  private freshModerated(item: Item | undefined): Set<string> {
    if (
      item === undefined ||
      this.now() - num(item['checkedAt']) > MAX_FACT_AGE_MS
    ) {
      return new Set();
    }
    return new Set((item['channels']?.L ?? []).map(value => str(value)));
  }

  private async batchGet(
    keys: ReadonlyArray<{pk: string; sk: string}>,
  ): Promise<Item[]> {
    const items: Item[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      let pending: Item[] | undefined = keys.slice(i, i + 100).map(keyOf);
      for (let attempt = 0; pending && pending.length > 0; attempt++) {
        if (attempt === 3) {
          throw new Error('DynamoDB left keys unprocessed');
        }
        const result: BatchGetItemCommandOutput = await this.client.send(
          new BatchGetItemCommand({
            RequestItems: {[this.tableName]: {Keys: pending}},
          }),
        );
        items.push(...(result.Responses?.[this.tableName] ?? []));
        pending = result.UnprocessedKeys?.[this.tableName]?.Keys;
      }
    }
    return items;
  }
}

/** Every enabled rule in the table that parses; others are logged. */
export async function loadRules(
  client: Dynamo,
  tableName: string,
): Promise<TeamRule[]> {
  const rules: TeamRule[] = [];
  let start: Item | undefined;
  do {
    const page = await client.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: RULES_INDEX,
        KeyConditionExpression: 'gsi2pk = :rules',
        ExpressionAttributeValues: {':rules': {S: RULES_PARTITION}},
        ExclusiveStartKey: start,
      }),
    );
    for (const item of page.Items ?? []) {
      const teamId = str(item['pk']).slice('TEAM#'.length);
      try {
        rules.push({teamId, rule: parseRule(JSON.parse(str(item['rule'])))});
      } catch (error) {
        // A bad rule matches nobody; the rest still apply.
        console.error(
          JSON.stringify({
            message: 'invalid rule skipped',
            team: teamId,
            rule: str(item['sk']),
            error: String(error),
          }),
        );
      }
    }
    start = page.LastEvaluatedKey;
  } while (start);
  return rules;
}

/** The team scopes setting in `item`, or off if it's missing or invalid. */
export function parseTeamScopes(item: Item | undefined): TeamScopes {
  const mode = item?.['mode']?.S;
  if (mode !== 'off' && mode !== 'canary' && mode !== 'on') {
    return TEAM_SCOPES_OFF;
  }
  const canary = (item?.['canary']?.L ?? []).map(value => str(value));
  return {mode, canary};
}

function keyOf(key: {pk: string; sk: string}): Item {
  return {pk: {S: key.pk}, sk: {S: key.sk}};
}

function str(value: AttributeValue | undefined): string {
  return value?.S ?? '';
}

function num(value: AttributeValue | undefined): number {
  return value?.N === undefined ? Number.NaN : Number(value.N);
}
