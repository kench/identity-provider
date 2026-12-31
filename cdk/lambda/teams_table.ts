/**
 * @fileoverview The teams the deployed triggers use: the table named by the
 * `TEAMS_TABLE` environment variable.
 */

import {DynamoDBClient} from '@aws-sdk/client-dynamodb';

import {TableTeams} from './teams_store';
import type {Teams} from './teams_store';

/** The environment variable naming the teams table. */
export const TEAMS_TABLE_ENV = 'TEAMS_TABLE';

let teams: Teams | undefined;

/** The teams table, created on first use and reused across requests. */
export function teamsTable(): Teams {
  if (teams === undefined) {
    const tableName = process.env[TEAMS_TABLE_ENV];
    if (!tableName) {
      throw new Error(`${TEAMS_TABLE_ENV} isn't set`);
    }
    teams = new TableTeams(new DynamoDBClient({}), tableName);
  }
  return teams;
}
