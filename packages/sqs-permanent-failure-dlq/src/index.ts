import type {
  MessageAttributeValue,
  SendMessageBatchRequestEntry,
  SendMessageCommandInput,
} from '@aws-sdk/client-sqs';
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import type {
  FailureAccumulator,
  Logger,
  PermanentFailure,
  PermanentFailureHandler,
} from '@driimus/lambda-batch-processor';
import type { ProcessableRecord } from '@driimus/lambda-batch-processor/types/index.js';
import type { SQSEvent, SQSRecord } from 'aws-lambda';

/**
 * SQS batch actions can only manipulate up to 10 messages.
 *
 * @see https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-batch-api-actions.html
 */
const MAX_BATCH_SIZE = 10;

export class PermanentFailureDLQHandler implements PermanentFailureHandler<SQSEvent> {
  protected logger: Logger | undefined;

  #client: SQSClient | undefined;
  readonly #maxConcurrency: number;

  constructor(
    public readonly queueUrl: string,
    {
      client,
      logger,
      maxConcurrency = 1,
    }: {
      client?: SQSClient;
      logger?: Logger;
      /** Maximum in-flight batch sends per invocation. Defaults to one. */
      maxConcurrency?: number;
    } = {},
  ) {
    this.#client = client;
    this.logger = logger;
    this.#maxConcurrency =
      Number.isSafeInteger(maxConcurrency) && maxConcurrency > 0 ? maxConcurrency : 1;
  }

  protected get client() {
    if (!this.#client) this.#client = new SQSClient({});
    return this.#client;
  }

  async handleRejections(
    accumulator: FailureAccumulator<ProcessableRecord<SQSEvent>>,
  ): Promise<void> {
    const { permanentFailures } = accumulator;
    const messageBatches = Failure.toMessageBatch(permanentFailures.values());
    const batchCount = Math.ceil(permanentFailures.length / MAX_BATCH_SIZE);
    const concurrency = Math.min(this.#maxConcurrency, batchCount);

    // All workers share the generator. A send failure exits the for-of loop,
    // closing the generator so other workers cannot take another batch.
    const sendBatches = async () => {
      for (const Entries of messageBatches) {
        await this.client.send(
          new SendMessageBatchCommand({
            QueueUrl: this.queueUrl,
            Entries,
          }),
        );
      }
    };

    const results = await Promise.allSettled(Array.from({ length: concurrency }, sendBatches));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
      this.logger?.error(failure.reason, 'Failed handling permanent failures');
      /**
       * TODO: the java powertools fail everything to re-process the entire batch
       * in this case.
       *
       * Which approach is better?
       */
      accumulator.surfacePermanentFailures();
    }
  }
}

const Failure = {
  *toMessageBatch(iterator: IteratorObject<PermanentFailure<SQSRecord>>) {
    let chunk: ReturnType<typeof Failure.toEntry>[];
    while (true) {
      chunk = iterator.take(MAX_BATCH_SIZE).map(Failure.toEntry).toArray();
      if (chunk.length === 0) return;
      yield chunk;
    }
  },
  toEntry(this: void, { record }: PermanentFailure<SQSRecord>): SendMessageBatchRequestEntry {
    return {
      Id: record.messageId,
      MessageBody: record.body,
      MessageAttributes: Failure.getMessageAttributes(record),
    };
  },
  getMessageAttributes({ messageAttributes }: SQSRecord) {
    const attributes: SendMessageCommandInput['MessageAttributes'] = {};

    for (const [name, attribute] of Object.entries(messageAttributes)) {
      attributes[name] = {
        DataType: attribute.dataType,
        StringValue: attribute.stringValue,
        BinaryValue: attribute.binaryValue ? Buffer.from(attribute.binaryValue) : undefined,
        // TODO: these types are not implemented yet
        // StringListValues: attribute.stringListValues,
        // BinaryListValues: attribute.binaryListValues,
      } as MessageAttributeValue;
    }

    return attributes;
  },
};
