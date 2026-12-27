import { Console } from 'node:console';
import { Stream } from 'node:stream';
import { setImmediate } from 'node:timers/promises';

import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import {
  sqsEventFactory,
  sqsMessageAttributeFactory,
  sqsRecordFactory,
} from '@driimus/aws-event-factory';
import { FailureAccumulator, SQSBatchProcessor } from '@driimus/lambda-batch-processor';
import { faker } from '@faker-js/faker';
import type { SQSRecord } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { Factory } from 'fishery';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PermanentFailureDLQHandler } from '../src/index.js';

const mockSQS = mockClient(SQSClient);

beforeEach(() => {
  mockSQS.reset();
});

const accumulatorFactory = Factory.define<FailureAccumulator<SQSRecord>>(
  () => new FailureAccumulator<SQSRecord>((record) => record.messageId),
);

const makeFailures = (count: number) =>
  accumulatorFactory.build({
    permanentFailures: sqsRecordFactory.buildList(count).map((record) => ({
      record,
      reason: 'invalid message',
    })),
  });

describe('PermanentFailureDLQHandler', () => {
  const queueUrl = faker.internet.url();
  const toDLQHandler = new PermanentFailureDLQHandler(queueUrl, {
    logger: new Console({ stdout: new Stream.PassThrough(), stderr: new Stream.PassThrough() }),
  });

  let failures: FailureAccumulator<SQSRecord>;
  const permanentFailures = sqsRecordFactory
    .buildList(2, {
      messageAttributes: {
        attributeOne: sqsMessageAttributeFactory.string().build(),
        attributeTwo: sqsMessageAttributeFactory.number().build(),
        attributeThree: sqsMessageAttributeFactory.binary().build(),
        attributeFour: sqsMessageAttributeFactory.binary().build({ binaryValue: undefined }),
      },
    })
    .map((record) => {
      return { record, reason: faker.lorem.sentence() };
    });

  beforeEach(() => {
    failures = accumulatorFactory.build({ permanentFailures });
  });

  it('should send provided records to the configured queue', async () => {
    mockSQS.resolves({});

    await expect(toDLQHandler.handleRejections(failures)).resolves.toBeUndefined();
    expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(1);
    expect(mockSQS.commandCalls(SendMessageBatchCommand).at(0)?.args).toMatchObject([
      {
        input: {
          QueueUrl: queueUrl,
          Entries: expect.objectContaining({ length: failures.permanentFailures.length }),
        },
      },
    ]);
  });

  it('should surface rejections', async () => {
    mockSQS.rejectsOnce({});

    const surfacePermanentFailures = vi.spyOn(failures, 'surfacePermanentFailures');

    await expect(toDLQHandler.handleRejections(failures)).resolves.toBeUndefined();
    expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(1);
    expect(surfacePermanentFailures).toHaveBeenCalled();
  });

  it('should not publish for empty failure lists', async () => {
    mockSQS.rejectsOnce({});

    await expect(
      toDLQHandler.handleRejections(accumulatorFactory.build({ permanentFailures: [] })),
    ).resolves.toBeUndefined();
    expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(0);
  });

  it('should move messages in batches of 10', async () => {
    mockSQS.resolves({});

    const permanentFailures = sqsRecordFactory.buildList(12).map((record) => {
      return { record, reason: faker.lorem.sentence() };
    });

    await expect(
      toDLQHandler.handleRejections(accumulatorFactory.build({ permanentFailures })),
    ).resolves.toBeUndefined();
    expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(
      Math.ceil(permanentFailures.length / 10),
    );
  });

  describe('batch concurrency', () => {
    it.each([{}, { maxConcurrency: 0 }, { maxConcurrency: 1.5 }])(
      'sends one batch at a time for options %j',
      async (options) => {
        const first = Promise.withResolvers<void>();
        mockSQS.callsFakeOnce(() => first.promise).resolves({});

        const handler = new PermanentFailureDLQHandler(queueUrl, options);
        const pending = handler.handleRejections(makeFailures(25));
        expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(1);

        first.resolve();
        await pending;
        expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(3);
      },
    );

    it('limits the number of workers to the available batches', async () => {
      mockSQS.resolves({});
      const handler = new PermanentFailureDLQHandler(queueUrl, {
        maxConcurrency: Number.MAX_SAFE_INTEGER,
      });

      await handler.handleRejections(failures);
      expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(1);
    });

    it('refills a free slot without waiting for the first batch', async () => {
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      mockSQS
        .callsFakeOnce(() => first.promise)
        .callsFakeOnce(() => second.promise)
        .resolves({});
      const handler = new PermanentFailureDLQHandler(queueUrl, { maxConcurrency: 2 });
      const batch = makeFailures(25);

      const pending = handler.handleRejections(batch);
      expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(2);
      second.resolve();
      await setImmediate();
      expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(3);

      first.resolve();
      await pending;
      const entries = mockSQS
        .commandCalls(SendMessageBatchCommand)
        .map((call) => call.args[0].input.Entries);
      expect(entries.map((group) => group?.length)).toEqual([10, 10, 5]);
      expect(entries.flat().map((entry) => entry?.Id)).toEqual(
        batch.permanentFailures.map(({ record }) => record.messageId),
      );
    });

    it('stops taking new batches on failure and waits for in-flight sends', async () => {
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      mockSQS.callsFakeOnce(() => first.promise).callsFakeOnce(() => second.promise);
      const logger = { info: vi.fn(), error: vi.fn() };
      const handler = new PermanentFailureDLQHandler(queueUrl, { maxConcurrency: 2, logger });
      const batch = makeFailures(25);
      const settled = vi.fn();

      const pending = handler.handleRejections(batch).then(settled);
      expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(2);
      second.reject(new Error('send failed'));
      await setImmediate();
      expect(settled).not.toHaveBeenCalled();

      first.resolve();
      await pending;
      expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(2);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(batch.batchItemFailures).toEqual(
        batch.permanentFailures.map(({ record }) => ({ itemIdentifier: record.messageId })),
      );
    });

    it('reports simultaneous rejections only once', async () => {
      mockSQS.rejects(new Error('send failed'));
      const handler = new PermanentFailureDLQHandler(queueUrl, { maxConcurrency: 2 });
      const batch = makeFailures(25);
      const surface = vi.spyOn(batch, 'surfacePermanentFailures');

      await handler.handleRejections(batch);
      expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(2);
      expect(surface).toHaveBeenCalledTimes(1);
    });

    it('stops immediately when the client throws synchronously', async () => {
      const client = new SQSClient({});
      const send = vi.fn(() => {
        throw new Error('synchronous failure');
      });
      client.send = send;
      const handler = new PermanentFailureDLQHandler(queueUrl, { client, maxConcurrency: 2 });
      const batch = makeFailures(25);
      const surface = vi.spyOn(batch, 'surfacePermanentFailures');

      await handler.handleRejections(batch);
      expect(send).toHaveBeenCalledTimes(1);
      expect(surface).toHaveBeenCalledTimes(1);
    });

    it('waits for a pending send if preparing the next batch throws', async () => {
      const first = Promise.withResolvers<void>();
      mockSQS.callsFakeOnce(() => first.promise);
      const handler = new PermanentFailureDLQHandler(queueUrl, { maxConcurrency: 2 });
      const batch = makeFailures(25);
      const record = sqsRecordFactory.build();
      Object.defineProperty(record, 'messageAttributes', {
        get() {
          throw new Error('unreadable attributes');
        },
      });
      batch.permanentFailures[10] = { record, reason: 'invalid message' };
      const surface = vi.spyOn(batch, 'surfacePermanentFailures');

      const pending = handler.handleRejections(batch);
      await setImmediate();
      expect(surface).not.toHaveBeenCalled();
      first.resolve();
      await pending;
      expect(mockSQS.commandCalls(SendMessageBatchCommand)).toHaveLength(1);
      expect(surface).toHaveBeenCalledTimes(1);
    });
  });

  it('should be injectable into batch processors', async () => {
    mockSQS.resolves({});
    const failureHandlerSpy = vi.spyOn(toDLQHandler, 'handleRejections');

    class ValidationError extends Error {
      override message = 'Validation error';
    }

    const processor = new SQSBatchProcessor(
      // eslint-disable-next-line @typescript-eslint/require-await
      async (record) => {
        if (record.body === 'invalid body') throw new ValidationError();
      },
      {
        nonRetryableErrorHandler: toDLQHandler,
        nonRetryableErrors: [ValidationError],
      },
    );

    const invalidRecord = sqsRecordFactory.build({ body: 'invalid body' });

    await expect(
      processor.process(
        sqsEventFactory.build({ Records: [invalidRecord, ...sqsRecordFactory.buildList(2)] }),
      ),
    ).resolves.toStrictEqual({
      batchItemFailures: [],
    });
    expect(failureHandlerSpy).toHaveBeenCalledTimes(1);
    expect(failureHandlerSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        permanentFailures: [
          expect.objectContaining({
            record: invalidRecord,
            reason: expect.any(ValidationError),
          }),
        ],
      }),
      undefined,
    );
  });
});
