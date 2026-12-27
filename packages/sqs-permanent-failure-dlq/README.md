# @driimus/sqs-permanent-failure-dlq

[![npm](https://img.shields.io/npm/v/@driimus/sqs-permanent-failure-dlq.svg?style=flat)](https://www.npmjs.com/package/@driimus/sqs-permanent-failure-dlq)

Non-retryable error handler for [`@driimus/lambda-batch-processor`](../lambda-batch-processor/README.md)
that sends corresponding SQS messages to a dead-letter SQS queue.

## Installation

> [!WARNING]
> This is an ES only package. Before installing, make sure that your project's configuration supports ECMAScript modules.

```sh
pnpm add @driimus/lambda-batch-processor @driimus/sqs-permanent-failure-dlq @aws-sdk/client-sqs
```

### Type hints

For types to work as expected, `@types/aws-lambda` must be installed:

```sh
pnpm add --save-dev @types/aws-lambda

```

## Usage

```ts
import { SQSBatchProcessor } from '@driimus/lambda-batch-processor';
import { PermanentFailureDLQHandler } from '@driimus/sqs-permanent-failure-dlq';

const queueUrl = 'https://queue.amazonaws.com/80398EXAMPLE/MyQueue'; // your queue url

const processor = new SQSBatchProcessor(
  async (record) => {
    /** do stuff */
  },
  {
    nonRetryableErrorHandler: new PermanentFailureDLQHandler(queueUrl),
  },
);

export const handler = processor.process;
```

### Batch concurrency

By default the handler sends one batch of up to 10 messages at a time.
Set `maxConcurrency` to limit how many batch requests can be in flight during
one call to `handleRejections`. It accepts a positive safe integer and falls
back to 1 for other values.

```ts
const failureHandler = new PermanentFailureDLQHandler(queueUrl, { maxConcurrency: 3 });
```

Concurrent requests can arrive out of order. Keep the default if send order matters.
If a send throws or rejects, the handler waits for outstanding requests without
sending any more batches. As before, it reports all permanent failures for retry,
including messages already sent to the dead-letter queue.

### Custom SQS Client

By default, every instance of the handler will instantiate a new SQS client.
It is possible to provide a custom client,
which is especially helpful in scenarios where additional instrumentation is required,
or you need to reuse the client elsewhere.

```ts
import { SQSClient } from '@aws-sdk/client-sqs';
import { PermanentFailureDLQHandler } from '@driimus/sqs-permanent-failure-dlq';

const sqs = new SQSClient({
  /** custom config */
});

const queueUrl = 'https://queue.amazonaws.com/80398EXAMPLE/MyQueue'; // your queue url

const nonRetryableErrorHandler = new PermanentFailureDLQHandler(queueUrl, { client: sqs });
```
