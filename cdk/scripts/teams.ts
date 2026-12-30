/**
 * @fileoverview Team management from the command line, with the operator's
 * own AWS credentials (docs/teams.md):
 *
 * ```sh
 * npx tsx scripts/teams.ts create --name "Kenley Workspace"
 * npx tsx scripts/teams.ts add-rule --team <id> --rule '<rule JSON>'
 * npx tsx scripts/teams.ts team-scopes --mode canary --canary '<iss>#<sub>'
 * ```
 */

import {parseArgs} from 'node:util';

import {DynamoDBClient} from '@aws-sdk/client-dynamodb';

import {TEAMS_TABLE_NAME} from '../lambda/teams_items';
import {TeamsAdmin} from './teams_admin';

/** The region the teams table is in. */
const REGION = 'us-west-2';

const USAGE = `Usage: npx tsx scripts/teams.ts <command> [options]

  create --name <name> [--description <text>]   prints the new team's ID
  rename --team <id> --name <name>
  disable --team <id> | enable --team <id>
  add-rule --team <id> --rule <JSON>            prints the rule's ID
  remove-rule --team <id> --rule-id <id>
  add-member --team <id> --user <iss>#<sub>
  remove-member --team <id> --user <iss>#<sub>
  team-scopes --mode off|canary|on [--canary <iss>#<sub>]...
  list`;

/** Runs one command; `print` gets its output. */
export async function run(
  argv: string[],
  admin: TeamsAdmin,
  print: (line: string) => void,
): Promise<void> {
  const {positionals, values} = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: {type: 'string'},
      description: {type: 'string'},
      team: {type: 'string'},
      rule: {type: 'string'},
      'rule-id': {type: 'string'},
      user: {type: 'string'},
      mode: {type: 'string'},
      canary: {type: 'string', multiple: true},
    },
  });
  const need = (name: keyof typeof values): string => {
    const value = values[name];
    if (typeof value !== 'string' || value === '') {
      throw new Error(`--${name} is required\n\n${USAGE}`);
    }
    return value;
  };
  switch (positionals[0]) {
    case 'create':
      print(await admin.create(need('name'), values.description));
      return;
    case 'rename':
      return admin.rename(need('team'), need('name'));
    case 'disable':
      return admin.setStatus(need('team'), 'disabled');
    case 'enable':
      return admin.setStatus(need('team'), 'active');
    case 'add-rule':
      print(await admin.addRule(need('team'), need('rule')));
      return;
    case 'remove-rule':
      return admin.removeRule(need('team'), need('rule-id'));
    case 'add-member':
      return admin.addMember(need('team'), need('user'));
    case 'remove-member':
      return admin.removeMember(need('team'), need('user'));
    case 'team-scopes':
      return admin.setTeamScopes({
        mode: need('mode') as 'off' | 'canary' | 'on',
        canary: values.canary ?? [],
      });
    case 'list':
      for (const item of await admin.list()) {
        print(
          [
            item['pk']?.S,
            item['sk']?.S,
            item['friendlyName']?.S ?? item['rule']?.S ?? '',
            item['status']?.S ?? '',
          ]
            .join('\t')
            .trimEnd(),
        );
      }
      return;
    default:
      throw new Error(USAGE);
  }
}

if (require.main === module) {
  const admin = new TeamsAdmin(
    new DynamoDBClient({region: REGION}),
    TEAMS_TABLE_NAME,
  );
  run(process.argv.slice(2), admin, line => console.log(line)).catch(
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
