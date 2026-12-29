import Elysia from "elysia";
import type * as z from "zod";
import { sql } from "kysely";
import { general } from "#/shared/database/general-db";
import { validatePermission } from "#/lib/validators";
import { createAdminActivityLog } from "../private.model";
import { storeItemCreateSchema } from "@repo/shared/schemas/store";
import { normalizeStoreCommand } from "@repo/shared/schemas/store/payment";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { checkStoreKitLimit } from "../../store/lib/compliance";

async function createStoreItem(values: z.infer<typeof storeItemCreateSchema>) {
  return await general.transaction().execute(async (trx) => {
    if (values.type === "kit") {
      // Serialize kit creation across API replicas. The current catalog has
      // one server scope (Bisquite); add a server key when another server uses it.
      await sql`select pg_advisory_xact_lock(hashtext('store_items:kit'))`.execute(trx);
      const current = await trx
        .selectFrom("store_items")
        .select(sql<number>`count(*)::int`.as("count"))
        .where("type", "=", "kit")
        .executeTakeFirstOrThrow();

      const limitError = checkStoreKitLimit(Number(current.count));
      if (limitError) return { status: limitError } as const;
    }

    const data = await trx
      .insertInto("store_items")
      .values(values)
      .returningAll()
      .executeTakeFirstOrThrow();

    return { status: "ok" as const, data };
  });
}

export const storeItemCreate = new Elysia()
  .use(validatePermission("store.item.create"))
  .post("/create", async ({ body, status }) => {
    const result = await createStoreItem({
      ...body,
      command: normalizeStoreCommand(body.command),
      refund_cmd: normalizeStoreCommand(body.refund_cmd),
    });

    if (result.status === "STORE_KIT_LIMIT") {
      return status(400, wrapError("STORE_KIT_LIMIT"));
    }

    return { data: result.data };
  }, {
    body: storeItemCreateSchema,
    afterResponse: ({ permission, nickname: initiator }) => {
      createAdminActivityLog({ initiator, event: permission });
    },
    detail: {
      summary: buildRouteSummary("Create store item"),
    },
  });
