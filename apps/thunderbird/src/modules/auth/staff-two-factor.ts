/**
 * Anyone with at least one panel permission is staff for the purpose of the
 * second-factor requirement. Player roles have no panel permissions.
 */
export function requiresStaffTwoFactor(
	permissions: ReadonlySet<string>,
	twoFactorEnabled: boolean,
): boolean {
	return permissions.size > 0 && !twoFactorEnabled;
}
