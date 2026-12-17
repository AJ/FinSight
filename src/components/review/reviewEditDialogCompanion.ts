import { format } from "date-fns";
// parseFormDate lives in the parse module; re-exported here to keep this companion's public
// surface stable for ReviewEditDialog and its tests.
export { parseFormDate } from "@/lib/parsers/dateParser";

// min/max for the date input, matching the hard-reason validity window
// [2000-01-01, today]. Keeps free-typed dates (e.g. year 2520) out of the field.
export function dateInputBounds(): { min: string; max: string } {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return { min: "2000-01-01", max: format(today, "yyyy-MM-dd") };
}
