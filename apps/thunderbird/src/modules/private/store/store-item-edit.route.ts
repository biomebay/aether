import Elysia, { t } from "elysia";
import type * as z from "zod";
import { sql } from "kysely";
import { general } from "#/shared/database/general-db";
import type { StoreItems } from "@gen/db/general";
import { validatePermission } from "#/lib/validators";
import { createAdminActivityLog } from "../private.model";
import {
  EDITABLE_FIELDS,
  getStoreItemComplianceError,
  storeItemEditSchema,
} from "@repo/shared/schemas/store";
import { normalizeStoreCommand } from "@repo/shared/schemas/store/payment";
import type { Selectable } from "kysely";
import { buildUpdates } from "#/helpers/object";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers";
import { store } from "../../store/items/store-items.model";
import { checkStoreKitLimit } from "../../store/lib/compliance";

const PERMISSION = "store.item.update" as const;

export async function editStoreItem(id: number, values: z.infer<typeof storeItemEditSchema>) {
  const normalized = values.map((entry) => {
    if (entry.field === "command" || entry.field === "refund_cmd") {
      return {
        ...entry,
        value: normalizeStoreCommand(typeof entry.value === "string" ? entry.value : null),
      };
    }

    if (entry.field === "title" || entry.field === "value") {
      return {
        ...entry,
        value: typeof entry.value === "string" ? entry.value.trim() : entry.value,
      };
    }

    return entry;
  });

  const updates = buildUpdates<Selectable<StoreItems>>(normalized as { field: keyof Selectable<StoreItems>; value: Selectable<StoreItems>[keyof Selectable<StoreItems>] }[]);
  const fields = normalized.map((o) => o.field);

  return await general.transaction().execute(async (trx) => {
    const current = await trx
      .selectFrom("store_items")
      .selectAll()
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();

    if (!current) return { status: "not_found" as const };

    if (updates.type === "kit" && current.type !== "kit") {
      await sql`select pg_advisory_xact_lock(hashtext('store_items:kit'))`.execute(trx);
      const count = await trx
        .selectFrom("store_items")
        .select(sql<number>`count(*)::int`.as("count"))
        .where("type", "=", "kit")
        .executeTakeFirstOrThrow();

      const limitError = checkStoreKitLimit(Number(count.count));
      if (limitError) return { status: "kit_limit" as const };
    }

    const complianceError = getStoreItemComplianceError({
      ...current,
      ...updates,
    }, {
      type: current.type,
      gameplay_impact: current.gameplay_impact,
    });

    if (complianceError) {
      return { status: "invalid" as const, message: complianceError };
    }

    const data = await trx
      .updateTable("store_items")
      .set(updates)
      .where("id", "=", id)
      .returning(fields)
      .executeTakeFirstOrThrow();

    return { status: "ok" as const, data };
  });
}

const storeItemEdit = new Elysia()
  .use(validatePermission(PERMISSION))
  .post("/:id/edit", async ({ params: { id }, body, status }) => {
    const result = await editStoreItem(id, body);

    if (result.status === "not_found") {
      return status(404, wrapError("ITEM_NOT_FOUND"));
    }

    if (result.status === "invalid") {
      return status(400, wrapError("STORE_ITEM_COMPLIANCE_INVALID"));
    }

    if (result.status === "kit_limit") {
      return status(400, wrapError("STORE_KIT_LIMIT"));
    }

    return { data: result.data };
  }, {
    params: t.Object({ id: t.Number() }),
    body: storeItemEditSchema,
    afterResponse: ({ permission, nickname: initiator }) => {
      createAdminActivityLog({ initiator, event: permission });
    },
    detail: {
      summary: buildRouteSummary("Edit store item"),
    },
  });

const storeItemEditFields = new Elysia()
  .use(validatePermission("store.item.update"))
  .get("/editable-fields", async () => ({ data: EDITABLE_FIELDS }), {
    detail: {
      summary: buildRouteSummary("Get editable store item fields"),
    },
  });

const storeItemGet = new Elysia()
  .use(validatePermission("store.item.update"))
  .get("/:id", async ({ params: { id }, status }) => {
    const data = await store.getItemForEdit(id);

    if (!data) return status(404, wrapError("ITEM_NOT_FOUND"));

    return { data };
  }, {
    params: t.Object({ id: t.Number() }),
    detail: {
      summary: buildRouteSummary("Get a store item for editing"),
    },
  });

export const storeItemEditGroup = new Elysia()
  .group("", app => app
    .use(storeItemEditFields)
    .use(storeItemGet)
    .use(storeItemEdit)
  );
