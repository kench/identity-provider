/**
 * @fileoverview Managing teams in the teams table (layout in
 * `lambda/teams_items.ts`): what `scripts/teams.ts` runs. Each operation is
 * one DynamoDB call, transactional where two items must change together.
 */

import {
  DeleteItemCommand,
  PutItemCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import type {ScanCommandOutput} from '@aws-sdk/client-dynamodb';

import {parseRule} from '../lambda/rules';
import {isTeamId, newTeamId} from '../lambda/team_ids';
import {
  META,
  RULES_PARTITION,
  TEAM_SCOPES_KEY,
  memberKey,
  ruleKey,
  teamKey,
  teamNameKey,
  userKey,
} from '../lambda/teams_items';
import type {TeamScopes} from '../lambda/teams_items';
import type {Dynamo, Item} from '../lambda/teams_store';

/** The longest friendly name. */
export const MAX_NAME_LENGTH = 64;

/** Team management on one teams table. */
export class TeamsAdmin {
  constructor(
    private readonly client: Dynamo,
    private readonly tableName: string,
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = () => newTeamId(),
  ) {}

  /** Creates a team; its friendly name must be unused. Returns its ID. */
  async create(friendlyName: string, description?: string): Promise<string> {
    const name = checkName(friendlyName);
    const id = this.newId();
    const meta: Item = {
      pk: {S: teamKey(id)},
      sk: {S: META},
      friendlyName: {S: name},
      status: {S: 'active'},
      createdAt: {S: new Date(this.now()).toISOString()},
    };
    if (description) {
      meta['description'] = {S: description};
    }
    await this.client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          {
            Put: {
              TableName: this.tableName,
              Item: meta,
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          this.claimName(name, id),
        ],
      }),
    );
    return id;
  }

  /** Renames a team; the new friendly name must be unused. */
  async rename(teamId: string, friendlyName: string): Promise<void> {
    const name = checkName(friendlyName);
    const old = await this.meta(teamId);
    const oldName = old['friendlyName']?.S ?? '';
    const items = [
      {
        Update: {
          TableName: this.tableName,
          Key: {pk: {S: teamKey(teamId)}, sk: {S: META}},
          UpdateExpression: 'SET friendlyName = :name',
          ConditionExpression: 'friendlyName = :old',
          ExpressionAttributeValues: {':name': {S: name}, ':old': {S: oldName}},
        },
      },
    ];
    if (teamNameKey(oldName) === teamNameKey(name)) {
      // Only the case changes: the name stays claimed by this team.
      await this.client.send(
        new TransactWriteItemsCommand({TransactItems: items}),
      );
      return;
    }
    await this.client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          ...items,
          this.claimName(name, teamId),
          {
            Delete: {
              TableName: this.tableName,
              Key: {pk: {S: teamNameKey(oldName)}, sk: {S: 'NAME'}},
            },
          },
        ],
      }),
    );
  }

  /** Disables or re-enables a team. A disabled team is never in a token. */
  async setStatus(teamId: string, status: 'active' | 'disabled') {
    await this.client.send(
      new UpdateItemCommand({
        TableName: this.tableName,
        Key: {pk: {S: teamKey(checkTeam(teamId))}, sk: {S: META}},
        UpdateExpression: 'SET #status = :status',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: {'#status': 'status'},
        ExpressionAttributeValues: {':status': {S: status}},
      }),
    );
  }

  /** Adds an enabled rule to a team. Returns the rule's ID. */
  async addRule(teamId: string, ruleJson: string): Promise<string> {
    const rule = parseRule(JSON.parse(ruleJson));
    await this.meta(teamId);
    const ruleId = this.newId();
    await this.client.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: {
          pk: {S: teamKey(teamId)},
          sk: {S: ruleKey(ruleId)},
          rule: {S: JSON.stringify(rule)},
          enabled: {BOOL: true},
          gsi2pk: {S: RULES_PARTITION},
          gsi2sk: {S: `${teamKey(teamId)}#${ruleKey(ruleId)}`},
          createdAt: {S: new Date(this.now()).toISOString()},
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return ruleId;
  }

  /** Removes a team's rule. */
  async removeRule(teamId: string, ruleId: string): Promise<void> {
    await this.client.send(
      new DeleteItemCommand({
        TableName: this.tableName,
        Key: {pk: {S: teamKey(checkTeam(teamId))}, sk: {S: ruleKey(ruleId)}},
      }),
    );
  }

  /** Adds an explicit member, `<iss>#<sub>`. */
  async addMember(teamId: string, user: string): Promise<void> {
    const [issuer, sub] = splitUser(user);
    await this.meta(teamId);
    await this.client.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: {
          pk: {S: teamKey(teamId)},
          sk: {S: memberKey(issuer, sub)},
          gsi1pk: {S: userKey(issuer, sub)},
          gsi1sk: {S: teamKey(teamId)},
          addedAt: {S: new Date(this.now()).toISOString()},
        },
      }),
    );
  }

  /** Removes an explicit member, `<iss>#<sub>`. */
  async removeMember(teamId: string, user: string): Promise<void> {
    const [issuer, sub] = splitUser(user);
    await this.client.send(
      new DeleteItemCommand({
        TableName: this.tableName,
        Key: {
          pk: {S: teamKey(checkTeam(teamId))},
          sk: {S: memberKey(issuer, sub)},
        },
      }),
    );
  }

  /** Sets who gets team scopes. */
  async setTeamScopes(scopes: TeamScopes): Promise<void> {
    if (!['off', 'canary', 'on'].includes(scopes.mode)) {
      throw new Error('mode is off, canary or on');
    }
    scopes.canary.forEach(splitUser);
    await this.client.send(
      new PutItemCommand({
        TableName: this.tableName,
        Item: {
          pk: {S: TEAM_SCOPES_KEY.pk},
          sk: {S: TEAM_SCOPES_KEY.sk},
          mode: {S: scopes.mode},
          canary: {L: scopes.canary.map(user => ({S: user}))},
        },
      }),
    );
  }

  /** Every team's items (its own, rules and members), sorted by key. */
  async list(): Promise<Item[]> {
    const items: Item[] = [];
    let start: Item | undefined;
    do {
      const page: ScanCommandOutput = await this.client.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression: 'begins_with(pk, :team)',
          ExpressionAttributeValues: {':team': {S: 'TEAM#'}},
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start);
    const key = (item: Item) => `${item['pk']?.S} ${item['sk']?.S}`;
    return items.sort((a, b) => key(a).localeCompare(key(b)));
  }

  /** A team's own item; fails if there's no such team. */
  private async meta(teamId: string): Promise<Item> {
    const page = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk AND sk = :meta',
        ExpressionAttributeValues: {
          ':pk': {S: teamKey(checkTeam(teamId))},
          ':meta': {S: META},
        },
        ConsistentRead: true,
      }),
    );
    const item = page.Items?.[0];
    if (item === undefined) {
      throw new Error(`no team ${teamId}`);
    }
    return item;
  }

  private claimName(name: string, teamId: string) {
    return {
      Put: {
        TableName: this.tableName,
        Item: {
          pk: {S: teamNameKey(name)},
          sk: {S: 'NAME'},
          team: {S: teamId},
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      },
    };
  }
}

function checkName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_NAME_LENGTH) {
    throw new Error(`friendly names are 1 to ${MAX_NAME_LENGTH} characters`);
  }
  return trimmed;
}

function checkTeam(teamId: string): string {
  if (!isTeamId(teamId)) {
    throw new Error(`not a team ID: ${teamId}`);
  }
  return teamId;
}

/** `<iss>#<sub>` as `[iss, sub]`. */
export function splitUser(user: string): [string, string] {
  const separator = user.lastIndexOf('#');
  if (separator <= 0 || separator === user.length - 1) {
    throw new Error(`users are <iss>#<sub>: ${user}`);
  }
  return [user.slice(0, separator), user.slice(separator + 1)];
}
