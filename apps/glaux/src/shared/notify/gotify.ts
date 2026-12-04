import { getEnv } from "../env";
import { appLogger } from "../logger";

/**
 * Single alert channel: every service reports through Gotify, and glaux is the
 * only place that posts to it. Delivery is best-effort and never throws.
 *
 * Returns whether Gotify accepted the message, so a caller can report it.
 */
export async function sendGotify(title: string, message: string): Promise<boolean> {
	const { GOTIFY_URL, GOTIFY_TOKEN } = getEnv();

	if (!GOTIFY_URL || !GOTIFY_TOKEN) return false;

	try {
		const response = await fetch(`${GOTIFY_URL.replace(/\/$/, "")}/message`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"X-Gotify-Key": GOTIFY_TOKEN,
			},
			body: JSON.stringify({ title, message, priority: 5 }),
		});

		if (!response.ok) {
			appLogger.error(`gotify rejected the alert: ${response.status} ${await response.text()}`);
			return false;
		}

		return true;
	} catch (error) {
		// Alerting must never take the service down.
		appLogger.error(`gotify alert failed: ${String(error)}`);
		return false;
	}
}
