import { mock } from "bun:test";

export type PublishedMessage = { subject: string; data: string };

/**
 * Publish calls recorded by the mocked NATS client.
 *
 * `mock.module` is process-wide and the first registration wins for modules
 * that are already imported, so every test file must install the same mock.
 * Sharing one capture array keeps assertions independent of the file order.
 */
export const published: PublishedMessage[] = [];

export function installNatsMock(): void {
	mock.module("#/shared/nats/client", () => {
		const instance = {
			publish: (subject: string, data: string) => {
				published.push({ subject, data });
			},
			subscribe: () => ({ unsubscribe: () => {} }),
		};

		return {
			natsService: {
				getInstance: () => instance,
				getOptionalInstance: () => null,
			},
		};
	});
}
