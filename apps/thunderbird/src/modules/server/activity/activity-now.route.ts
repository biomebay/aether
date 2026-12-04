import Elysia, { t } from "elysia";
import { getPlayerStatus } from "./activity.model";
import { buildRouteSummary } from "#/lib/routes";
import { withData } from "#/shared/schemas";

export type PlayerActivityPayload =
  | {
    type: "online";
    nickname: string;
    server: string;
    issued_date: Date;
  }
  | {
    type: "offline";
    nickname: string;
    issued_date: Date | null;
  };

const onlinePayload = t.Object({
  type: t.Literal("online"),
  nickname: t.String(),
  server: t.String(),
  issued_date: t.String(),
});

const offlinePayload = t.Object({
  type: t.Literal("offline"),
  nickname: t.String(),
  issued_date: t.Nullable(t.String()),
});

export const activityNow = new Elysia()
  .get("/now/:nickname", async ({ params: { nickname } }) => {
    const data: PlayerActivityPayload = await getPlayerStatus(nickname);

    return {
      data: data.type === "online"
        ? { ...data, issued_date: data.issued_date.toISOString() }
        : { ...data, issued_date: data.issued_date?.toISOString() ?? null },
    };
  }, {
    response: {
      200: withData(t.Union([onlinePayload, offlinePayload])),
    },
    detail: {
      summary: buildRouteSummary("Get activity now")
    }
  })
