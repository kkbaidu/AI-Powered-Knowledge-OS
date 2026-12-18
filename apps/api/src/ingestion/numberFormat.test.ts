import { describe, expect, it } from "vitest";
import { numberFormat } from "./numberFormat.js";

const show = (value: number, format: number | string, date1904 = false) =>
  typeof format === "number" ? numberFormat(format, undefined, date1904)(value) : numberFormat(164, format, date1904)(value);

describe("numberFormat", () => {
  it.each([
    [0.1 + 0.2, 0, "0.3"],
    [0.06, 9, "6%"],
    [0.0625, 10, "6.25%"],
    [48000, 3, "48,000"],
    [-1234.5, 4, "-1,234.50"],
    [48000, '"$"#,##0.00', "$48,000.00"],
    [1200, "[$GH₵-468] #,##0", "GH₵ 1,200"],
    [1200, "#,##0 [$€-407]", "1,200 €"],
    [40, '0 "kg"', "40 kg"],
    [2_500_000, '#,##0.0,,"M"', "2.5M"],
    [7, "0000", "0007"],
    [-5, "#,##0_);(#,##0)", "-5"],
    [-5, "#,##0;[Red]-#,##0", "-5"],
    [1.5, "0.##", "1.5"],
    [0.5, "# ?/?", "0.5"],
    [12345, "0.00E+00", "12345"],
    [500, '[>=1000]0.0,"K";0', "500"],
  ])("shows %s with format %s as %s", (value, format, shown) => {
    expect(show(value, format)).toBe(shown);
  });

  it.each([
    [46447, 14, "2027-03-01"],
    [46447, "dd/mm/yyyy", "2027-03-01"],
    [46447, "[$-F800]dddd, mmmm dd, yyyy", "2027-03-01"],
    [46447.5, 22, "2027-03-01 12:00"],
    [0.75, 20, "18:00"],
    [1.5, "[h]:mm", "36:00"],
    [1, 14, "1900-01-01"],
    [61, 14, "1900-03-01"],
  ])("writes the date %s with format %s as %s", (value, format, shown) => {
    expect(show(value, format)).toBe(shown);
  });

  it("counts from 1904 when the workbook does, and leaves impossible dates as numbers", () => {
    expect(show(46447 - 1462, 14, true)).toBe("2027-03-01");
    expect(show(-3, 14)).toBe("-3");
    expect(show(1e12, 14)).toBe("1000000000000");
  });
});
