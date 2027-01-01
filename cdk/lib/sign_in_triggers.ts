/**
 * @fileoverview The user pool's sign-in triggers and the allowlist they check.
 *
 * - Pre sign-up refuses local users and users who aren't from one of our
 *   providers, before their user is created.
 * - Inbound federation, at every federated sign-in, records the channels a
 *   Twitch user moderates (LLD 16, section 7.1).
 * - Pre token generation, at every token issue, refreshes included, decides
 *   who may sign in (the allowlist, or any team, for Twitch users), adds
 *   `idp_iss` and `idp_sub`, and the team scopes.
 *
 * The code is in `lambda/`.
 */

import * as path from 'node:path';

import {Duration, RemovalPolicy} from 'aws-cdk-lib';
import {
  CfnUserPool,
  LambdaVersion,
  UserPoolOperation,
} from 'aws-cdk-lib/aws-cognito';
import type {UserPool} from 'aws-cdk-lib/aws-cognito';
import {
  AttributeType,
  BillingMode,
  Table,
  TableClass,
} from 'aws-cdk-lib/aws-dynamodb';
import type {ITable} from 'aws-cdk-lib/aws-dynamodb';
import {PolicyStatement, Role, ServicePrincipal} from 'aws-cdk-lib/aws-iam';
import {Architecture, Runtime} from 'aws-cdk-lib/aws-lambda';
import {NodejsFunction} from 'aws-cdk-lib/aws-lambda-nodejs';
import {LogGroup, RetentionDays} from 'aws-cdk-lib/aws-logs';
import {Construct} from 'constructs';

import {ALLOWLIST_TABLE_ENV} from '../lambda/allowlist_table';
import {
  MODERATED_CHANNELS_MODE_ENV,
  TWITCH_CLIENT_ID_ENV,
} from '../lambda/inbound_federation';
import {RULES_INDEX, USER_INDEX} from '../lambda/teams_items';
import {TEAMS_TABLE_ENV} from '../lambda/teams_table';

/** The allowlist table's name, which the setup guide's commands use. */
export const ALLOWLIST_TABLE_NAME = 'identity-provider-allowlist';

/** The start of each trigger's log group name. */
export const LOG_GROUP_PREFIX = '/identity-provider/';

/**
 * Whether the inbound federation trigger asks Twitch for moderated channels
 * (`on`) or only logs that it ran (`log`). Its first deploy was `log`, which
 * showed that the trigger works on the Essentials plan (LLD 16, section 7.5).
 * Set it back to `log` to stop asking Twitch.
 */
export const MODERATED_CHANNELS_MODE: 'log' | 'on' = 'on';

/** What the triggers need. */
export interface SignInTriggersProps {
  /** The user pool the triggers run for. */
  readonly userPool: UserPool;
  /** The teams table. */
  readonly teams: ITable;
  /**
   * Our Twitch app's client ID, which the inbound federation trigger sends
   * with the user's token. Not a secret.
   */
  readonly twitchClientId: string;
}

/** The sign-in triggers, their allowlist table and their logs. */
export class SignInTriggers extends Construct {
  /**
   * The allowlist: one item per user who may sign in through an allowlisted
   * provider, keyed by the provider's issuer (`issuer`) and the user's `sub`
   * there (`sub`).
   */
  readonly allowlist: Table;
  /** The pre sign-up trigger. */
  readonly preSignUp: NodejsFunction;
  /** The inbound federation trigger. */
  readonly inboundFederation: NodejsFunction;
  /** The pre token generation trigger. */
  readonly preTokenGeneration: NodejsFunction;

  constructor(scope: Construct, id: string, props: SignInTriggersProps) {
    super(scope, id);

    this.allowlist = new Table(this, 'Allowlist', {
      tableName: ALLOWLIST_TABLE_NAME,
      partitionKey: {name: 'issuer', type: AttributeType.STRING},
      sortKey: {name: 'sub', type: AttributeType.STRING},
      tableClass: TableClass.STANDARD,
      billingMode: BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: {pointInTimeRecoveryEnabled: true},
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const teams = props.teams.tableArn;

    this.preSignUp = this.trigger('PreSignUp', 'pre_sign_up', {}, []);

    this.inboundFederation = this.trigger(
      'InboundFederation',
      'inbound_federation',
      {
        [TEAMS_TABLE_ENV]: props.teams.tableName,
        [MODERATED_CHANNELS_MODE_ENV]: MODERATED_CHANNELS_MODE,
        [TWITCH_CLIENT_ID_ENV]: props.twitchClientId,
      },
      [
        // The rules, for the channels they name.
        new PolicyStatement({
          actions: ['dynamodb:Query'],
          resources: [`${teams}/index/${RULES_INDEX}`],
        }),
        // Only users' own items: their moderated channels.
        new PolicyStatement({
          actions: ['dynamodb:PutItem'],
          resources: [teams],
          conditions: {
            'ForAllValues:StringLike': {'dynamodb:LeadingKeys': ['USER#*']},
          },
        }),
      ],
    );

    this.preTokenGeneration = this.trigger(
      'PreTokenGeneration',
      'pre_token_generation',
      {
        [ALLOWLIST_TABLE_ENV]: this.allowlist.tableName,
        [TEAMS_TABLE_ENV]: props.teams.tableName,
      },
      [
        new PolicyStatement({
          actions: ['dynamodb:GetItem'],
          resources: [this.allowlist.tableArn],
        }),
        new PolicyStatement({
          actions: ['dynamodb:GetItem', 'dynamodb:BatchGetItem'],
          resources: [teams],
        }),
        new PolicyStatement({
          actions: ['dynamodb:Query'],
          resources: [
            `${teams}/index/${USER_INDEX}`,
            `${teams}/index/${RULES_INDEX}`,
          ],
        }),
      ],
    );

    props.userPool.addTrigger(UserPoolOperation.PRE_SIGN_UP, this.preSignUp);
    // Version 2 events are the ones that can add claims to access tokens.
    props.userPool.addTrigger(
      UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG,
      this.preTokenGeneration,
      LambdaVersion.V2_0,
    );
    // The CDK's UserPool has no inbound federation trigger yet.
    const cfnUserPool = props.userPool.node.defaultChild as CfnUserPool;
    cfnUserPool.addPropertyOverride('LambdaConfig.InboundFederation', {
      LambdaArn: this.inboundFederation.functionArn,
      LambdaVersion: 'V1_0',
    });
    this.inboundFederation.addPermission('UserPoolInvoke', {
      principal: new ServicePrincipal('cognito-idp.amazonaws.com'),
      sourceArn: props.userPool.userPoolArn,
    });
  }

  /**
   * A trigger function that can only write to its own log group, plus
   * `statements`.
   */
  private trigger(
    id: string,
    name: string,
    environment: Record<string, string>,
    statements: PolicyStatement[],
  ): NodejsFunction {
    const logGroup = new LogGroup(this, `${id}Logs`, {
      // Named, so that the setup guide can say where refusals are logged.
      logGroupName: `${LOG_GROUP_PREFIX}${name.replaceAll('_', '-')}`,
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // Not the default role, whose managed policy can write to any log group.
    const role = new Role(this, `${id}Role`, {
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
    });
    logGroup.grantWrite(role);
    for (const statement of statements) {
      role.addToPolicy(statement);
    }

    return new NodejsFunction(this, id, {
      entry: path.join(__dirname, '..', 'lambda', `${name}.ts`),
      runtime: Runtime.NODEJS_26_X,
      architecture: Architecture.ARM_64,
      memorySize: 256,
      // Cognito waits at most 5 seconds for a trigger.
      timeout: Duration.seconds(5),
      environment,
      role,
      logGroup,
      bundling: {minify: true},
    });
  }
}
