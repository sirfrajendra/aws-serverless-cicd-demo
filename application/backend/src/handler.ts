import { randomUUID } from 'node:crypto';

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb';

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';

const client = new DynamoDBClient({});
const dynamodb = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.TABLE_NAME!;

type TaskStatus = 'OPEN' | 'IN_PROGRESS' | 'DONE';

interface Task {
  id: string;
  title: string;
  description?: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
}

interface AppSyncEvent {
  info: {
    fieldName: string;
  };
  arguments: Record<string, any>;
}

export const handler = async (event: AppSyncEvent) => {
  console.log('Received AppSync event:', JSON.stringify(event));

  switch (event.info.fieldName) {
    case 'createTask':
      return createTask(event.arguments.input);

    case 'getTask':
      return getTask(event.arguments.id);

    case 'listTasks':
      return listTasks();

    case 'updateTask':
      return updateTask(event.arguments.input);

    case 'deleteTask':
      return deleteTask(event.arguments.id);

    default:
      throw new Error(`Unknown GraphQL field: ${event.info.fieldName}`);
  }
};

async function createTask(input: {
  title: string;
  description?: string;
}): Promise<Task> {
  const now = new Date().toISOString();

  const task: Task = {
  id: randomUUID(),
  title: input.title,
  ...(input.description !== undefined
    ? { description: input.description }
    : {}),
  status: 'OPEN',
  createdAt: now,
  updatedAt: now,
  };

  await dynamodb.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: task,
    }),
  );

  return task;
}

async function getTask(id: string): Promise<Task | null> {
  const result = await dynamodb.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { id },
    }),
  );

  return (result.Item as Task) ?? null;
}

async function listTasks(): Promise<Task[]> {
  const result = await dynamodb.send(
    new ScanCommand({
      TableName: TABLE_NAME,
    }),
  );

  return (result.Items ?? []) as Task[];
}

async function updateTask(input: {
  id: string;
  title?: string;
  description?: string;
  status?: TaskStatus;
}): Promise<Task | null> {
  const existing = await getTask(input.id);

  if (!existing) {
    return null;
  }

  const updates: string[] = [];
  const expressionValues: Record<string, unknown> = {};
  const expressionNames: Record<string, string> = {};

  if (input.title !== undefined) {
    updates.push('#title = :title');
    expressionNames['#title'] = 'title';
    expressionValues[':title'] = input.title;
  }

  if (input.description !== undefined) {
    updates.push('#description = :description');
    expressionNames['#description'] = 'description';
    expressionValues[':description'] = input.description;
  }

  if (input.status !== undefined) {
    updates.push('#status = :status');
    expressionNames['#status'] = 'status';
    expressionValues[':status'] = input.status;
  }

  if (updates.length === 0) {
    return existing;
  }

  updates.push('#updatedAt = :updatedAt');
  expressionNames['#updatedAt'] = 'updatedAt';
  expressionValues[':updatedAt'] = new Date().toISOString();

  const result = await dynamodb.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { id: input.id },
      UpdateExpression: `SET ${updates.join(', ')}`,
      ExpressionAttributeNames: expressionNames,
      ExpressionAttributeValues: expressionValues,
      ReturnValues: 'ALL_NEW',
    }),
  );

  return result.Attributes as Task;
}

async function deleteTask(id: string): Promise<Task | null> {
  const result = await dynamodb.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { id },
      ReturnValues: 'ALL_OLD',
    }),
  );

  return (result.Attributes as Task) ?? null;
}