import test from "node:test";
import assert from "node:assert/strict";
import {communityActivity} from "./src/components/community.js";

test("community excludes only the source cutoff period from last-observed-edit estimates", () => {
  const rows = [
    {period: "2025", active_editors: 100, arrivals: 30, departures: 20, departure_rate: 0.2},
    {period: "2026", active_editors: 80, arrivals: 10, departures: 80, departure_rate: 1.0},
  ];
  const displayRows = communityActivity(rows, "2026");
  assert.deepEqual(displayRows.map(row => row.last_observed_edit_rate), [0.2, null]);
  assert.deepEqual(displayRows.map(row => row.last_observed_editors), [20, null]);
  assert.deepEqual(displayRows.map(row => row.previously_active_editors), [70, 70]);
  assert.equal(rows[1].departure_rate, 1.0);
  assert.equal(communityActivity(rows.slice(0, 1), "2026")[0].last_observed_edit_rate, 0.2);
});
