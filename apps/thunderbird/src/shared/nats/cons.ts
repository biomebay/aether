import { startOrderConsumer } from "#/shared/nats/command";
import type { ConsumerConfig, ConsumerUpdateConfig } from "@nats-io/jetstream";

type ConsumerSpec = ConsumerUpdateConfig & {
  stream_name: string;
  /** Durable name: without it the server deletes an idle consumer after ~5s. */
  durable_name: string;
  name: string;
  /** Only applies when the consumer is created; an existing one keeps its position. */
  deliver_policy?: ConsumerConfig["deliver_policy"];
  /** Explicit acks are required for redelivery and the dead-letter path. */
  ack_policy?: ConsumerConfig["ack_policy"];
};

export const ORDER_MAX_DELIVER = 10;
export const ORDER_ACK_WAIT_NS = 30 * 1_000_000_000; // 30s

export const NATS_CONSUMERS: Record<string, ConsumerSpec[]> = {
  order: [
    {
      stream_name: "events",
      name: "a",
      durable_name: "a",
      // Do not replay commands published before this consumer was created.
      deliver_policy: "new",
      ack_policy: "explicit",
      max_deliver: ORDER_MAX_DELIVER,
      ack_wait: ORDER_ACK_WAIT_NS,
      max_ack_pending: 100,
      filter_subject: "order",
    }
  ],
};

export const NATS_JS_STREAMS = [
  { name: "events", subjects: ["order"] },
  // Terminal command messages are stored here for inspection instead of being
  // redelivered forever.
  { name: "dlq", subjects: ["order.dlq"] },
];

export const NATS_CONSUMERS_CB = [
  { name: "startOrder", cb: () => startOrderConsumer() },
]
