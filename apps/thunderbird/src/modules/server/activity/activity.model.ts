import { general } from "#/shared/database/general-db";
import dayjs from "dayjs";
import type { PlayerActivityPayload } from "./activity-now.route";
import { getEnv } from "#/shared/env";
import { serverStatusService } from "../status/index.model";

/** Latest join/quit event; `null` means the account never played. */
async function getLastActivity(nickname: string): Promise<Date | null> {
  const row = await general
    .selectFrom("activity_users")
    .select("event")
    .where("nickname", "=", nickname)
    .orderBy("event", "desc")
    .limit(1)
    .executeTakeFirst();

  return row ? dayjs(row.event).toDate() : null;
}

export async function getPlayerStatus(nickname: string): Promise<PlayerActivityPayload> {
  try {
    const playerStatus = await serverStatusService.getPlayerStatusGlobal({
      nickname,
      panelPassword: getEnv().PANEL_PASSWORD,
      panelUser: getEnv().PANEL_USER,
    })

    if (playerStatus) {
      const { currentServer } = playerStatus

      return { type: "online", nickname, server: currentServer.trim().toLowerCase(), issued_date: dayjs().toDate() }
    }

    return { type: "offline", nickname, issued_date: await getLastActivity(nickname) }
  } catch (e) {
    return { nickname, type: "offline", issued_date: null }
  }
}
