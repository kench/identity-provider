import {Match, Template} from 'aws-cdk-lib/assertions';

import {TEAMS_TABLE_NAME} from '../lambda/teams_items';
import {TWITCH_OAUTH_SECRET_NAME} from '../lib/user_pool_stack';

import {testStack} from './test_stack';

function synthesize(): Template {
  return Template.fromStack(testStack().userPool);
}

function only(template: Template, type: string, props: object = {}) {
  const found = Object.entries(
    template.findResources(type, {Properties: Match.objectLike(props)}),
  );
  expect(found).toHaveLength(1);
  return {id: found[0][0], properties: found[0][1]['Properties']};
}

describe('Teams', () => {
  it('keeps the teams table, with its two indexes', () => {
    synthesize().hasResource('AWS::DynamoDB::Table', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        TableName: TEAMS_TABLE_NAME,
        KeySchema: [
          {AttributeName: 'pk', KeyType: 'HASH'},
          {AttributeName: 'sk', KeyType: 'RANGE'},
        ],
        AttributeDefinitions: [
          {AttributeName: 'pk', AttributeType: 'S'},
          {AttributeName: 'sk', AttributeType: 'S'},
          {AttributeName: 'gsi1pk', AttributeType: 'S'},
          {AttributeName: 'gsi1sk', AttributeType: 'S'},
          {AttributeName: 'gsi2pk', AttributeType: 'S'},
          {AttributeName: 'gsi2sk', AttributeType: 'S'},
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            KeySchema: [
              {AttributeName: 'gsi1pk', KeyType: 'HASH'},
              {AttributeName: 'gsi1sk', KeyType: 'RANGE'},
            ],
            Projection: {ProjectionType: 'ALL'},
          },
          {
            IndexName: 'gsi2',
            KeySchema: [
              {AttributeName: 'gsi2pk', KeyType: 'HASH'},
              {AttributeName: 'gsi2sk', KeyType: 'RANGE'},
            ],
            Projection: {ProjectionType: 'ALL'},
          },
        ],
        TableClass: 'STANDARD',
        BillingMode: 'PAY_PER_REQUEST',
        PointInTimeRecoverySpecification: {PointInTimeRecoveryEnabled: true},
        DeletionProtectionEnabled: true,
      },
    });
  });

  it('syncs Twitch teams every hour, without retries', () => {
    const template = synthesize();
    const table = only(template, 'AWS::DynamoDB::Table', {
      TableName: TEAMS_TABLE_NAME,
    }).id;
    const sync = only(template, 'AWS::Lambda::Function', {
      Role: {
        'Fn::GetAtt': [
          Match.stringLikeRegexp('^TeamsTwitchTeamSyncRole'),
          'Arn',
        ],
      },
    });
    expect(sync.properties).toMatchObject({
      Runtime: 'nodejs26.x',
      Architectures: ['arm64'],
      MemorySize: 256,
      Timeout: 60,
      Environment: {
        Variables: {
          TEAMS_TABLE: {Ref: table},
          TWITCH_OAUTH_SECRET: TWITCH_OAUTH_SECRET_NAME,
        },
      },
    });
    const rule = only(template, 'AWS::Events::Rule');
    expect(rule.properties).toMatchObject({
      ScheduleExpression: 'rate(1 hour)',
      State: 'ENABLED',
      Targets: [
        {
          Arn: {'Fn::GetAtt': [sync.id, 'Arn']},
          RetryPolicy: {MaximumRetryAttempts: 0},
        },
      ],
    });
    template.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      FunctionName: {'Fn::GetAtt': [sync.id, 'Arn']},
      Principal: 'events.amazonaws.com',
      SourceArn: {'Fn::GetAtt': [rule.id, 'Arn']},
    });
  });

  it('lets the sync only read rules, write Twitch rows and read its secret', () => {
    const template = synthesize();
    const table = only(template, 'AWS::DynamoDB::Table', {
      TableName: TEAMS_TABLE_NAME,
    }).id;
    const logs = only(template, 'AWS::Logs::LogGroup', {
      LogGroupName: '/identity-provider/twitch-team-sync',
    });
    expect(logs.properties.RetentionInDays).toBe(30);
    const policies = Object.entries(
      template.findResources('AWS::IAM::Policy'),
    ).filter(([id]) => id.startsWith('TeamsTwitchTeamSyncRole'));
    expect(policies).toHaveLength(1);
    const arn = {'Fn::GetAtt': [table, 'Arn']};
    const document = policies[0][1]['Properties']['PolicyDocument'];
    // The secret's ARN names the account and region; the test checks its end.
    const secret = document['Statement'][3]['Resource']['Fn::Join'][1];
    expect(secret[2]).toMatch(
      new RegExp(`:secret:${TWITCH_OAUTH_SECRET_NAME}-\\?{6}$`),
    );
    expect(document).toEqual({
      Statement: [
        {
          Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          Effect: 'Allow',
          Resource: {'Fn::GetAtt': [logs.id, 'Arn']},
        },
        {
          Action: 'dynamodb:Query',
          Effect: 'Allow',
          Resource: [arn, {'Fn::Join': ['', [arn, '/index/gsi2']]}],
        },
        {
          Action: ['dynamodb:PutItem', 'dynamodb:BatchWriteItem'],
          Condition: {
            'ForAllValues:StringLike': {'dynamodb:LeadingKeys': ['SOURCE#*']},
          },
          Effect: 'Allow',
          Resource: arn,
        },
        {
          Action: 'secretsmanager:GetSecretValue',
          Effect: 'Allow',
          Resource: {
            'Fn::Join': ['', ['arn:', {Ref: 'AWS::Partition'}, secret[2]]],
          },
        },
      ],
      Version: '2012-10-17',
    });
  });
});
