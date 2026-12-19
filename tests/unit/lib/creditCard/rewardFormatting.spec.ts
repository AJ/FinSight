import { describe, it, expect } from "vitest";
import { formatPoints } from "@/lib/creditCard/rewardFormatting";

describe("formatPoints", () => {
  it.each([null, undefined, NaN, Infinity])('keeps unknown points %s distinct from zero', amount => {
    expect(formatPoints(amount)).toBe('Not available');
  });
  it.each([0, 500, 999, 1000, 1034, 1500, 999999, 1000000, 2500000, 15000000, -1234, 1234.56789])(
    'preserves every digit of %s including corrections and fractional points', amount => {
      expect(formatPoints(amount)).toBe(amount.toLocaleString(undefined, { maximumFractionDigits: 10 }));
    });
});
