import assert from "node:assert/strict";
import {test} from "node:test";
import {aggregateEditSurvival} from "./src/components/business-metrics.js";

const rows = [
  {period: "2026-Q1", user_type: "registered", total_edits: 10, reverted_edits: 1},
  {period: "2026-Q1", user_type: "bot", total_edits: 1, reverted_edits: 1},
  {period: "2026-Q2", user_type: "registered", total_edits: 0, reverted_edits: 0},
];

test("edit survival is volume-weighted when editor types are combined", () => {
  assert.deepEqual(aggregateEditSurvival(rows), [
    {period: "2026-Q1", total_edits: 11, reverted_edits: 2, survival_rate: 9 / 11},
    {period: "2026-Q2", total_edits: 0, reverted_edits: 0, survival_rate: null},
  ]);
});

test("edit survival retains one independently filterable series per editor type", () => {
  assert.deepEqual(aggregateEditSurvival(rows, {breakdown: true}), [
    {period: "2026-Q1", user_type: "bot", total_edits: 1, reverted_edits: 1, survival_rate: 0},
    {period: "2026-Q1", user_type: "registered", total_edits: 10, reverted_edits: 1, survival_rate: 0.9},
    {period: "2026-Q2", user_type: "registered", total_edits: 0, reverted_edits: 0, survival_rate: null},
  ]);
});
