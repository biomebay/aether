import { logger } from "@repo/shared/utils/logger";
import type { ConnectionOptions, NatsConnection, Subscription } from "@nats-io/nats-core";
import { connect } from "@nats-io/transport-node";
import { NATS_CONSUMERS, NATS_CONSUMERS_CB, NATS_JS_STREAMS } from "./cons";
import { jetstreamManager } from "@nats-io/jetstream";
import { invariant } from "#/utils";
import { getEnv } from "#/shared/env"
import { isError } from "@repo/shared/utils";

const config: ConnectionOptions = {
  servers: [
    `nats://${getEnv().NATS_HOST}`
  ],
  user: getEnv().NATS_USER,
  pass: getEnv().NATS_PASSWORD,
  reconnect: true,
  maxReconnectAttempts: -1,
  reconnectTimeWait: 2000,
  // Game-server users may publish replies to this inbox, but cannot read it.
  inboxPrefix: "_INBOX.api",
}

export type NatsSubscription = {
  name: string;
  cb: (nc: NatsConnection) => Subscription;
};

let client: NatsConnection | null = null;

/**
 * Creates or updates every consumer declared in `NATS_CONSUMERS`. The order
 * consumer is durable, so this also recreates it after a manual delete or a
 * stream recreation instead of leaving the pipeline dead until the next boot.
 */
export async function ensureConsumers(): Promise<void> {
  const jsm = await jetstreamManager(natsService.getInstance());

  for (const spec of Object.entries(NATS_CONSUMERS).flatMap(([_, arr]) => arr)) {
    const { name, stream_name, durable_name, deliver_policy, ack_policy, ...config } = spec;
    let existing = await jsm.consumers.info(stream_name, name).catch(() => null);

    // The ack policy is immutable. Recreate the consumer when it was made with
    // the old "none" policy, otherwise acks, retries and the DLQ stay inactive.
    if (existing && ack_policy && existing.config.ack_policy !== ack_policy) {
      await jsm.consumers.delete(stream_name, name);
      natsService.logger.warn(`Consumer "${name}" recreated for ack_policy ${ack_policy}`);
      existing = null;
    }

    if (existing) {
      try {
        // Durable name, deliver and ack policies are immutable; keep them out of the update.
        await jsm.consumers.update(stream_name, name, config);
        natsService.logger.info(`Consumer "${name}" updated`);
      } catch (e) {
        // An older server may reject a mutable field. The consumer still
        // works; the client-side retry/DLQ limits remain active.
        natsService.logger.warn(`Consumer "${name}" update failed: ${isError(e) ? e.message : e}`);
      }
    } else {
      await jsm.consumers.add(stream_name, {
        name, durable_name, deliver_policy, ack_policy, ...config,
      });
      natsService.logger.info(`Consumer "${name}" added`);
    }
  }
}

export const natsService = {
  logger: logger.child({ name: "nats" }),
  async _init(): Promise<void> {
    try {
      this.logger.info(`Connecting to ${config.servers}`);
      client = await connect(config);
      this.logger.info(`Connected`);
    } catch (e) {
      this.logger.error("Connection error", isError(e) ? e.message : e);
      process.exit(1)
    }
  },
  getInstance(): NatsConnection {
    invariant(client, "Nats client is not initialized");
    return client;
  },
  getOptionalInstance(): NatsConnection | null {
    return client;
  },
  async close(): Promise<void> {
    if (!client) return;

    try {
      await client.drain();
      this.logger.info("Connection closed");
    } catch (e) {
      this.logger.error('Error closing connection', e);
      process.exit(1)
    }
  },
  async start({
    onStart,
    subscribers = [],
  }: {
    onStart?: () => void
    subscribers?: NatsSubscription[]
    } = {}) {
    onStart?.();

    await this._init();

    const nc = this.getInstance();

    try {
      for (const sub of subscribers) {
        sub.cb(nc);
        this.logger.info(`Subscribed to "${sub.name}"`)
      }
    } catch (e) {
      this.logger.error(`Error subscribing`, e);
    }

    const jsm = await jetstreamManager(nc);

    for (const { name, subjects } of NATS_JS_STREAMS) {
      try {
        await jsm.streams.add({ name, subjects });
        this.logger.info(`Stream "${name}" with ${subjects.map((d) => d).join(",")} added`);
      } catch (e) {
        this.logger.info(`Stream "${name}" with ${subjects.map((d) => d).join(",")} exists`);
      }
    }

    await ensureConsumers();

    for (const { name, cb } of NATS_CONSUMERS_CB) {
      try {
        cb();
        this.logger.info(`Consumer "${name}" started`);
      } catch (e) {
        this.logger.error(`Error starting consumer "${name}"`, e);
      }
    }
  }
}
