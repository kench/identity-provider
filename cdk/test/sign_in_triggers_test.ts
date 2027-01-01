import {Match, Template} from 'aws-cdk-lib/assertions';

import {TEAMS_TABLE_NAME} from '../lambda/teams_items';
import {TWITCH_OAUTH_SECRET_NAME} from '../lib/user_pool_stack';
import {
  ALLOWLIST_TABLE_NAME,
  MODERATED_CHANNELS_MODE,
} from '../lib/sign_in_triggers';

import {testStack} from './test_stack';

function synthesize(): Template {
  return Template.fromStack(testStack().userPool);
}

/** The logical ID of the only resource of `type` matching `props`. */
function idOf(template: Template, type: string, props: object = {}): string {
  const ids = Object.keys(
    template.findResources(type, {Properties: Match.objectLike(props)}),
  );
  expect(ids).toHaveLength(1);
  return ids[0];
}

describe('SignInTriggers', () => {
  it('keeps the allowlist table', () => {
    expect(ALLOWLIST_TABLE_NAME).toBe('identity-provider-allowlist');
    synthesize().hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        TableName: ALLOWLIST_TABLE_NAME,
        KeySchema: [
          {AttributeName: 'issuer', KeyType: 'HASH'},
          {AttributeName: 'sub', KeyType: 'RANGE'},
        ],
        AttributeDefinitions: [
          {AttributeName: 'issuer', AttributeType: 'S'},
          {AttributeName: 'sub', AttributeType: 'S'},
        ],
        TableClass: 'STANDARD',
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: {PointInTimeRecoveryEnabled: true},
        DeletionProtectionEnabled: true,
      },
    });
  });

  it('runs the three triggers, pre token generation with version 2 events', () => {
    const template = synthesize();
    const [preSignUp, inbound, preTokenGeneration] = [
      'PreSignUp',
      'InboundFederation',
      'PreTokenGeneration',
    ].map(name => functionId(template, name));
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      LambdaConfig: {
        PreSignUp: {'Fn::GetAtt': [preSignUp, 'Arn']},
        InboundFederation: {
          LambdaArn: {'Fn::GetAtt': [inbound, 'Arn']},
          LambdaVersion: 'V1_0',
        },
        PreTokenGenerationConfig: {
          LambdaArn: {'Fn::GetAtt': [preTokenGeneration, 'Arn']},
          LambdaVersion: 'V2_0',
        },
      },
    });
    const pool = idOf(template, 'AWS::Cognito::UserPool');
    for (const fn of [preSignUp, inbound, preTokenGeneration]) {
      template.hasResourceProperties('AWS::Lambda::Permission', {
        Action: 'lambda:InvokeFunction',
        FunctionName: {'Fn::GetAtt': [fn, 'Arn']},
        Principal: 'cognito-idp.amazonaws.com',
        SourceArn: {'Fn::GetAtt': [pool, 'Arn']},
      });
    }
  });

  it('reads moderated channels at Twitch sign-in', () => {
    expect(MODERATED_CHANNELS_MODE).toBe('on');
  });

  it('configures each function to answer within Cognito’s limit', () => {
    const template = synthesize();
    const allowlist = tableId(template, ALLOWLIST_TABLE_NAME);
    const teams = tableId(template, TEAMS_TABLE_NAME);
    const environments: Record<string, object | undefined> = {
      PreSignUp: undefined,
      InboundFederation: {
        TEAMS_TABLE: {Ref: teams},
        MODERATED_CHANNELS_MODE: 'on',
        // Our Twitch app's client ID, from the secret the provider uses.
        TWITCH_CLIENT_ID: `{{resolve:secretsmanager:${TWITCH_OAUTH_SECRET_NAME}:SecretString:clientId::}}`,
      },
      PreTokenGeneration: {
        ALLOWLIST_TABLE: {Ref: allowlist},
        TEAMS_TABLE: {Ref: teams},
      },
    };
    for (const [name, variables] of Object.entries(environments)) {
      const fn = template.toJSON()['Resources'][functionId(template, name)];
      expect(fn['Properties']).toMatchObject({
        Runtime: 'nodejs26.x',
        Architectures: ['arm64'],
        MemorySize: 256,
        Timeout: 5,
      });
      expect(fn['Properties']['Environment']).toEqual(
        variables && {Variables: variables},
      );
    }
    template.allResourcesProperties('AWS::Logs::LogGroup', {
      RetentionInDays: 30,
    });
    const names = Object.values(
      template.findResources('AWS::Logs::LogGroup'),
    ).map(group => group['Properties']['LogGroupName']);
    expect(names.sort()).toEqual([
      '/identity-provider/inbound-federation',
      '/identity-provider/pre-sign-up',
      '/identity-provider/pre-token-generation',
      '/identity-provider/twitch-team-sync',
    ]);
  });

  describe('lets each function do only its job', () => {
    const arn = (table: string) => ({'Fn::GetAtt': [table, 'Arn']});
    const index = (table: string, name: string) => ({
      'Fn::Join': ['', [arn(table), `/index/${name}`]],
    });

    function expectStatements(name: string, statements: object[]) {
      const template = synthesize();
      const roles = Object.entries(
        template.findResources('AWS::IAM::Role'),
      ).filter(([id]) => id.startsWith(`SignInTriggers${name}Role`));
      expect(roles).toHaveLength(1);
      const [roleId, roleResource] = roles[0];
      expect(roleResource['Properties']).toEqual({
        AssumeRolePolicyDocument: {
          Statement: [
            {
              Action: 'sts:AssumeRole',
              Effect: 'Allow',
              Principal: {Service: 'lambda.amazonaws.com'},
            },
          ],
          Version: '2012-10-17',
        },
      });
      const logs = Object.keys(
        template.findResources('AWS::Logs::LogGroup'),
      ).filter(id => id.startsWith(`SignInTriggers${name}Logs`));
      expect(logs).toHaveLength(1);
      const policies = Object.values(
        template.findResources('AWS::IAM::Policy', {
          Properties: {Roles: [{Ref: roleId}]},
        }),
      );
      expect(policies).toHaveLength(1);
      expect(policies[0]['Properties']['PolicyDocument']).toEqual({
        Statement: [
          {
            Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            Effect: 'Allow',
            Resource: arn(logs[0]),
          },
          ...statements,
        ],
        Version: '2012-10-17',
      });
    }

    it('pre sign-up: its logs only', () => {
      expectStatements('PreSignUp', []);
    });

    it('inbound federation: read the rules, write moderated channels', () => {
      const teams = tableId(synthesize(), TEAMS_TABLE_NAME);
      expectStatements('InboundFederation', [
        {
          Action: 'dynamodb:Query',
          Effect: 'Allow',
          Resource: index(teams, 'gsi2'),
        },
        {
          Action: 'dynamodb:PutItem',
          Condition: {
            'ForAllValues:StringLike': {'dynamodb:LeadingKeys': ['USER#*']},
          },
          Effect: 'Allow',
          Resource: arn(teams),
        },
      ]);
    });

    it('pre token generation: read the allowlist and teams', () => {
      const template = synthesize();
      const allowlist = tableId(template, ALLOWLIST_TABLE_NAME);
      const teams = tableId(template, TEAMS_TABLE_NAME);
      expectStatements('PreTokenGeneration', [
        {
          Action: 'dynamodb:GetItem',
          Effect: 'Allow',
          Resource: arn(allowlist),
        },
        {
          Action: ['dynamodb:GetItem', 'dynamodb:BatchGetItem'],
          Effect: 'Allow',
          Resource: arn(teams),
        },
        {
          Action: 'dynamodb:Query',
          Effect: 'Allow',
          Resource: [index(teams, 'gsi1'), index(teams, 'gsi2')],
        },
      ]);
    });
  });
});

/** The logical ID of the trigger function `name`. */
function functionId(template: Template, name: string): string {
  return idOf(template, 'AWS::Lambda::Function', {
    Role: {
      'Fn::GetAtt': [
        Match.stringLikeRegexp(`^SignInTriggers${name}Role`),
        'Arn',
      ],
    },
  });
}

/** The logical ID of the table named `name`. */
function tableId(template: Template, name: string): string {
  return idOf(template, 'AWS::DynamoDB::Table', {TableName: name});
}
