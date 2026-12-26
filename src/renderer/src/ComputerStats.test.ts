import { expect, it } from "vitest";
import { percentages } from "./ComputerStats";

it("shows capacity used and CPU busy since the last visible sample", () => {
  const sample = { disk: { free: 1, total: 3 }, cpu: { idle: 110, total: 240 }, ram: { free: 0, total: 100 } };
  expect(percentages(sample, null)).toEqual({ SSD: "67%", CPU: "—", RAM: "100%" });
  expect(percentages(sample, { idle: 100, total: 200 }).CPU).toBe("75%");
});

it("distinguishes idle from unavailable, empty or reset counters", () => {
  const cpu = { idle: 10, total: 20 };
  const sample = { disk: null, cpu, ram: { free: 0, total: 0 } };
  expect(percentages(sample, { idle: 0, total: 10 })).toEqual({ SSD: "—", CPU: "0%", RAM: "—" });
  expect(percentages(sample, cpu).CPU).toBe("—");
  expect(percentages(sample, { idle: 20, total: 30 }).CPU).toBe("—");
  expect(percentages(null, cpu)).toEqual({ SSD: "—", CPU: "—", RAM: "—" });
});
