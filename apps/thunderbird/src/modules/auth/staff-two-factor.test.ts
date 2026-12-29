import { describe, expect, it } from "bun:test";
import { requiresStaffTwoFactor } from "./staff-two-factor";

describe("requiresStaffTwoFactor", () => {
	it("does not require 2FA from regular players", () => {
		expect(requiresStaffTwoFactor(new Set(), false)).toBe(false);
		expect(requiresStaffTwoFactor(new Set(), true)).toBe(false);
	});

	it("requires 2FA from staff until it is enabled", () => {
		const staff = new Set(["store.item.read"]);
		expect(requiresStaffTwoFactor(staff, false)).toBe(true);
		expect(requiresStaffTwoFactor(staff, true)).toBe(false);
	});
});
