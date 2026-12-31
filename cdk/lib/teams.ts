/**
 * @fileoverview Teams (LLD 16): the teams table and the hourly Twitch team
 * sync that fills its Twitch team sources. The table's layout is in
 * `lambda/teams_items.ts`; teams and rules are managed with
 * `scripts/teams.ts` (docs/teams.md).
 */

import * as path from 'node:path';

import {ArnFormat, Duration, RemovalPolicy, Stack} from 'aws-cdk-lib';
import {
  AttributeType,
  BillingMode,
  ProjectionType,
  Table,
  TableClass,
} from 'aws-cdk-lib/aws-dynamodb';
import {Rule, Schedule} from 'aws-cdk-lib/aws-events';
import {LambdaFunction} from 'aws-cdk-lib/aws-events-targets';
import {PolicyStatement, Role, ServicePrincipal} from 'aws-cdk-lib/aws-iam';
import {Architecture, Runtime} from 'aws-cdk-lib/aws-lambda';
import {NodejsFunction} from 'aws-cdk-lib/aws-lambda-nodejs';
import {LogGroup, RetentionDays} from 'aws-cdk-lib/aws-logs';
import {Construct} from 'constructs';

import {TWITCH_SECRET_ENV} from '../lambda/twitch_team_sync';
import {TEAMS_TABLE_ENV} from '../lambda/teams_table';
import {RULES_INDEX, TEAMS_TABLE_NAME, USER_INDEX} from '../lambda/teams_items';

export {TEAMS_TABLE_NAME};

/** The start of the teams' log group names. */
const LOG_GROUP_PREFIX = '/identity-provider/';

/** What the teams need. */
export interface TeamsProps {
  /** The name of the Twitch app's secret (`clientId`, `clientSecret`). */
  readonly twitchSecretName: string;
}

/** The teams table and the Twitch team sync. */
export class Teams extends Construct {
  /** The teams table. */
  readonly table: Table;
  /** The hourly Twitch team sync. */
  readonly twitchTeamSync: NodejsFunction;

  constructor(scope: Construct, id: string, props: TeamsProps) {
    super(scope, id);

    this.table = new Table(this, 'Table', {
      tableName: TEAMS_TABLE_NAME,
      partitionKey: {name: 'pk', type: AttributeType.STRING},
      sortKey: {name: 'sk', type: AttributeType.STRING},
      tableClass: TableClass.STANDARD,
      billingMode: BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: {pointInTimeRecoveryEnabled: true},
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.table.addGlobalSecondaryIndex({
      indexName: USER_INDEX,
      partitionKey: {name: 'gsi1pk', type: AttributeType.STRING},
      sortKey: {name: 'gsi1sk', type: AttributeType.STRING},
      projectionType: ProjectionType.ALL,
    });
    this.table.addGlobalSecondaryIndex({
      indexName: RULES_INDEX,
      partitionKey: {name: 'gsi2pk', type: AttributeType.STRING},
      sortKey: {name: 'gsi2sk', type: AttributeType.STRING},
      projectionType: ProjectionType.ALL,
    });

    const logGroup = new LogGroup(this, 'TwitchTeamSyncLogs', {
      logGroupName: `${LOG_GROUP_PREFIX}twitch-team-sync`,
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const role = new Role(this, 'TwitchTeamSyncRole', {
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
    });
    logGroup.grantWrite(role);
    // Rules (to know which Twitch teams), and its own source items.
    role.addToPolicy(
      new PolicyStatement({
        actions: ['dynamodb:Query'],
        resources: [
          this.table.tableArn,
          `${this.table.tableArn}/index/${RULES_INDEX}`,
        ],
      }),
    );
    role.addToPolicy(
      new PolicyStatement({
        actions: ['dynamodb:PutItem', 'dynamodb:BatchWriteItem'],
        resources: [this.table.tableArn],
        conditions: {
          'ForAllValues:StringLike': {
            'dynamodb:LeadingKeys': ['SOURCE#*'],
          },
        },
      }),
    );
    role.addToPolicy(
      new PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        // Secrets Manager adds a random suffix to the name.
        resources: [
          Stack.of(this).formatArn({
            service: 'secretsmanager',
            resource: 'secret',
            resourceName: `${props.twitchSecretName}-??????`,
            arnFormat: ArnFormat.COLON_RESOURCE_NAME,
          }),
        ],
      }),
    );

    this.twitchTeamSync = new NodejsFunction(this, 'TwitchTeamSync', {
      entry: path.join(__dirname, '..', 'lambda', 'twitch_team_sync.ts'),
      runtime: Runtime.NODEJS_26_X,
      architecture: Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.minutes(1),
      environment: {
        [TEAMS_TABLE_ENV]: this.table.tableName,
        [TWITCH_SECRET_ENV]: props.twitchSecretName,
      },
      role,
      logGroup,
      bundling: {minify: true},
    });
    new Rule(this, 'TwitchTeamSyncSchedule', {
      description: 'Copies Twitch team members into the teams table',
      schedule: Schedule.rate(Duration.hours(1)),
      targets: [new LambdaFunction(this.twitchTeamSync, {retryAttempts: 0})],
    });
  }
}
