import { sendGotify } from "./gotify";

export type AlertSeverity = "info" | "warning" | "critical";

export type AlertMessage = {
	from: string;
	message: string;
	title?: string;
	severity?: AlertSeverity;
};

/**
 * Delivers one alert to Gotify, the only channel glaux reports to.
 *
 * Returns the delivery count (0 or 1) so the HTTP caller can tell whether the
 * message was accepted; a missing Gotify instance never throws into the caller.
 */
export async function sendAlert({ from, message, title, severity }: AlertMessage): Promise<number> {
	const text = severity && severity !== "info" ? `[${severity}] ${message}` : message;
	const delivered = await sendGotify(title ?? `${from} alert`, text);

	return delivered ? 1 : 0;
}
