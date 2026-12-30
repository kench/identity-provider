import type {AttributeValue} from '@aws-sdk/client-dynamodb';

import type {Dynamo, Item} from '../lambda/teams_store';

type Key = {pk: string; sk: string};

/** The input of a DynamoDB command, as far as the fake reads it. */
interface Input {
  TableName?: string;
  IndexName?: string;
  Key?: Item;
  Item?: Item;
  KeyConditionExpression?: string;
  FilterExpression?: string;
  ConditionExpression?: string;
  UpdateExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Item;
  ExclusiveStartKey?: Item;
  RequestItems?: Record<string, unknown>;
  TransactItems?: Record<string, Input>[];
}

/**
 * An in-memory DynamoDB table that understands exactly the calls the teams
 * code makes. `calls` records each command's name and input; `pageSize`
 * splits queries and scans into pages.
 */
export class FakeDynamo {
  readonly items = new Map<string, Item>();
  readonly calls: {name: string; input: Input}[] = [];
  pageSize = 1000;
  /** Throws on the next command of this name. */
  failNext?: string;
  /** Answers the next BatchGet or BatchWrite with everything unprocessed. */
  unprocessedNext = 0;

  readonly client: Dynamo = {
    send: (async (command: {constructor: {name: string}; input: Input}) =>
      this.handle(command.constructor.name, command.input)) as Dynamo['send'],
  };

  put(item: Item): void {
    this.items.set(id(keyOf(item)), item);
  }

  get(pk: string, sk: string): Item | undefined {
    return this.items.get(id({pk, sk}));
  }

  private async handle(name: string, input: Input): Promise<object> {
    this.calls.push({name, input});
    if (this.failNext === name) {
      this.failNext = undefined;
      throw new Error(`${name} failed`);
    }
    switch (name) {
      case 'GetItemCommand':
        return {Item: this.items.get(id(keyOf(input.Key!)))};
      case 'PutItemCommand':
        this.condition(input, input.Item!);
        this.put(input.Item!);
        return {};
      case 'DeleteItemCommand':
        this.items.delete(id(keyOf(input.Key!)));
        return {};
      case 'UpdateItemCommand':
        this.update(input);
        return {};
      case 'QueryCommand':
        return this.page(this.query(input), input);
      case 'ScanCommand':
        return this.page(this.filter([...this.items.values()], input), input);
      case 'BatchGetItemCommand':
        return this.batchGet(input);
      case 'BatchWriteItemCommand':
        return this.batchWrite(input);
      case 'TransactWriteItemsCommand':
        return this.transact(input);
    }
    throw new Error(`the fake doesn't know ${name}`);
  }

  private query(input: Input): Item[] {
    const values = input.ExpressionAttributeValues!;
    const expression = input.KeyConditionExpression!;
    const [hashName, hashValue] = expression.split(' AND ')[0].split(' = ');
    const hash = values[hashValue].S;
    let items = [...this.items.values()].filter(
      item => item[hashName]?.S === hash,
    );
    const beginsWith = /begins_with\(sk, (:\w+)\)/.exec(expression);
    if (beginsWith) {
      const prefix = values[beginsWith[1]].S!;
      items = items.filter(item => item['sk'].S!.startsWith(prefix));
    }
    const skEquals = / AND sk = (:\w+)/.exec(expression);
    if (skEquals) {
      items = items.filter(item => item['sk'].S === values[skEquals[1]].S);
    }
    const rangeName = input.IndexName ? `${input.IndexName}sk` : 'sk';
    items.sort((a, b) =>
      (a[rangeName]?.S ?? '').localeCompare(b[rangeName]?.S ?? ''),
    );
    return this.filter(items, input);
  }

  private filter(items: Item[], input: Input): Item[] {
    const values = input.ExpressionAttributeValues ?? {};
    const filter = input.FilterExpression;
    if (filter === 'generation <> :generation') {
      return items.filter(
        item => item['generation']?.N !== values[':generation'].N,
      );
    }
    if (filter === 'begins_with(pk, :team)') {
      return items.filter(item => item['pk'].S!.startsWith(values[':team'].S!));
    }
    return items;
  }

  private page(items: Item[], input: Input): object {
    const start = input.ExclusiveStartKey
      ? Number(input.ExclusiveStartKey['offset'].N)
      : 0;
    const end = start + this.pageSize;
    return {
      Items: items.slice(start, end),
      LastEvaluatedKey:
        end < items.length ? {offset: {N: String(end)}} : undefined,
    };
  }

  private batchGet(input: Input): object {
    const [[table, request]] = Object.entries(input.RequestItems!) as [
      string,
      {Keys: Item[]},
    ][];
    if (this.unprocessedNext > 0) {
      this.unprocessedNext--;
      return {Responses: {[table]: []}, UnprocessedKeys: {[table]: request}};
    }
    const found = request.Keys.flatMap(key => {
      const item = this.items.get(id(keyOf(key)));
      return item ? [item] : [];
    });
    return {Responses: {[table]: found}};
  }

  private batchWrite(input: Input): object {
    const [[table, requests]] = Object.entries(input.RequestItems!) as [
      string,
      {PutRequest?: {Item: Item}; DeleteRequest?: {Key: Item}}[],
    ][];
    if (this.unprocessedNext > 0) {
      this.unprocessedNext--;
      return {UnprocessedItems: {[table]: requests}};
    }
    for (const request of requests) {
      if (request.PutRequest) {
        this.put(request.PutRequest.Item);
      } else {
        this.items.delete(id(keyOf(request.DeleteRequest!.Key)));
      }
    }
    return {};
  }

  private transact(input: Input): object {
    const items = input.TransactItems!;
    for (const item of items) {
      const [kind, op] = Object.entries(item)[0];
      if (kind === 'Put') {
        this.condition(op, op.Item!);
      } else if (kind === 'Update') {
        this.condition(op, op.Key!);
      }
    }
    for (const item of items) {
      const [kind, op] = Object.entries(item)[0];
      if (kind === 'Put') {
        this.put(op.Item!);
      } else if (kind === 'Delete') {
        this.items.delete(id(keyOf(op.Key!)));
      } else {
        this.update(op);
      }
    }
    return {};
  }

  private condition(input: Input, keyItem: Item): void {
    const existing = this.items.get(id(keyOf(keyItem)));
    const condition = input.ConditionExpression;
    if (condition === 'attribute_not_exists(pk)' && existing) {
      throw conditionFailed();
    }
    if (condition === 'attribute_exists(pk)' && !existing) {
      throw conditionFailed();
    }
    if (
      condition === 'friendlyName = :old' &&
      existing?.['friendlyName']?.S !==
        input.ExpressionAttributeValues![':old'].S
    ) {
      throw conditionFailed();
    }
  }

  private update(input: Input): void {
    this.condition(input, input.Key!);
    const key = keyOf(input.Key!);
    const item: Item = {...(this.items.get(id(key)) ?? input.Key!)};
    const sets = input.UpdateExpression!.replace(/^SET /, '').split(', ');
    for (const set of sets) {
      const [name, value] = set.split(' = ');
      const attribute = input.ExpressionAttributeNames?.[name] ?? name;
      item[attribute] = input.ExpressionAttributeValues![value];
    }
    this.put(item);
  }
}

function keyOf(item: Item): Key {
  return {pk: item['pk'].S!, sk: item['sk'].S!};
}

function id(key: Key): string {
  return `${key.pk}\u0000${key.sk}`;
}

function conditionFailed(): Error {
  const error = new Error('The conditional request failed');
  error.name = 'ConditionalCheckFailedException';
  return error;
}

/** A string attribute. */
export function s(value: string): AttributeValue {
  return {S: value};
}

/** A number attribute. */
export function n(value: number): AttributeValue {
  return {N: String(value)};
}
