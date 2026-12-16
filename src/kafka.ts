import {
  Consumer,
  MessagesStreamFallbackModes,
  MessagesStreamModes,
  Producer,
  ProduceAcks,
  stringDeserializers,
  stringSerializers,
} from '@platformatic/kafka'

export interface Publisher {
  publish(topic: string, key: string, value: unknown): Promise<void>
  close(): Promise<void>
}

// Messages are keyed by ticket id and carry JSON; the client only sees strings.
export function createPublisher(brokers: string[]): Publisher {
  const producer = new Producer({
    clientId: 'feedback-processor-producer',
    bootstrapBrokers: brokers,
    serializers: stringSerializers,
    // Bound how long a send takes to fail when the broker is down (the API answers 503 after that).
    // Library defaults would take ~3 s against a refusing broker and ~23 s against a black-holed one.
    retries: 1,
    connectTimeout: 2000,
    timeout: 3000, // broker-side wait for the acks
    requestTimeout: 4000, // client-side wait for the response; must exceed `timeout`
  })
  return {
    async publish(topic, key, value) {
      // acks must be passed per send: the library default for non-idempotent sends is LEADER only.
      // Not `idempotent: true`: it forces unlimited retries and send() would never fail against a dead broker.
      // Retries can duplicate a message, so consumers must be idempotent on the ticket id (the message key).
      await producer.send({ messages: [{ topic, key, value: JSON.stringify(value) }], acks: ProduceAcks.ALL })
    },
    async close() {
      await producer.close()
    },
  }
}

// Offsets are never committed automatically: the caller commits a message only after it has handled it.
// - `await message.commit()` must be awaited: the promise settles once the offset has been stored.
// - Commits merge to the highest offset per partition, so commit in order; committing N+1 before N skips N.
// - A group with committed offsets resumes from them (COMMITTED); a new group id has none, so it falls back
//   to the beginning of the topic. (Mode EARLIEST would ignore committed offsets and replay on every restart.)
// To shut down: `await stream.close()`, then `await stream.consumer.close()`.
export function createGroupConsumer(brokers: string[], groupId: string): Consumer<string, string, string, string> {
  return new Consumer({
    clientId: `feedback-processor-${groupId}`,
    bootstrapBrokers: brokers,
    groupId,
    deserializers: stringDeserializers,
  })
}

export function consumeCommitted(consumer: Consumer<string, string, string, string>, topic: string) {
  return consumer.consume({
    topics: [topic],
    autocommit: false,
    mode: MessagesStreamModes.COMMITTED,
    fallbackMode: MessagesStreamFallbackModes.EARLIEST,
  })
}

export function createConsumer(brokers: string[], groupId: string, topic: string) {
  return consumeCommitted(createGroupConsumer(brokers, groupId), topic)
}
