import { localDate } from "./shared/dates.js";

// Online, Admin is closed except on one day. `value` is the ADMIN_OPEN_ON
// setting: a date like 2027-01-31, in Pacific time. Anything else means closed,
// so a missing setting or a typo can't open it. This comes on top of signing in
// and being on the list of admins, never instead of them.
export const isAdminDay = (value, at) => value === localDate(at, "America/Los_Angeles");
