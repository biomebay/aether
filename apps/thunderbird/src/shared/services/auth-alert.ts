import { getEnv } from "#/shared/env";
import { logger } from "@repo/shared/utils/logger";

const authAlertLogger = logger.child({ name: "auth-alert" });
const ALERT_TIMEOUT_MS = 2_500;

export type AuthAlertSeverity = "info" | "warning" | "critical";

export type AuthAlertInput = {
	title: string;
	message: string;
	severity?: AuthAlertSeverity;
};

/**
 * Sends an auth security alert through the existing alert fan-out (glaux ->
 * Gotify). Delivery is best effort: an alert outage must never break login,
 * recovery or 2FA routes, so failures are only logged.
 */
export async function sendAuthAlert({
	title,
	message,
	severity = "warning",
}: AuthAlertInput): Promise<boolean> {
	const { ALERT_URL, ALERT_KEY } = getEnv();

	if (!ALERT_URL || !ALERT_KEY) {
		authAlertLogger.info(`auth alert (channel not configured): ${severity} ${title} - ${message}`);
		return false;
	}

	try {
		const response = await fetch(ALERT_URL, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${ALERT_KEY}`,
			},
			body: JSON.stringify({
				from: "thunderbird/auth",
				title,
				message,
				severity,
			}),
			signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
		});

		if (!response.ok) {
			authAlertLogger.warn(`auth alert rejected: ${response.status} ${await response.text()}`);
			return false;
		}

		return true;
	} catch (error) {
		authAlertLogger.warn(`auth alert failed: ${String(error)}`);
		return false;
	}
}
