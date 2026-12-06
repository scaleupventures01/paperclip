import { DatabaseSync } from "node:sqlite";
import type { Db } from "@paperclipai/db";
import { drizzle } from "drizzle-orm/pg-proxy";
import { describe, expect, it, vi } from "vitest";
import { activityService } from "../services/activity.js";

const companyId = "company-1";
const issueId = "issue-1";
const foreignIssueId = "issue-2";
const timestamp = "2026-01-01T00:00:00.000Z";
const since = new Date(timestamp);
const oldTimestamp = "2025-12-31T23:59:59.999Z";
const oldRunTimes = { created_at: oldTimestamp, started_at: oldTimestamp, finished_at: oldTimestamp };

function run(id: string, nativeIssueId: string | null, contextIssueId: string, overrides = {}) {
  return {
    id,
    company_id: companyId,
    agent_id: "agent-1",
    status: "succeeded",
    native_issue_id: nativeIssueId,
    context_snapshot: { issueId: contextIssueId },
    created_at: timestamp,
    started_at: timestamp,
    finished_at: timestamp,
    ...overrides,
  };
}

function fixture(runs: ReturnType<typeof run>[]) {
  const db = new DatabaseSync(":memory:");
  const agents = [
    { id: "agent-1", company_id: companyId },
    { id: "agent-2", company_id: "company-2" },
  ];
  const select = vi.fn(async (query: string, params: unknown[]) => {
    // Run the generated SELECT against CTE fixtures using the shared SQL syntax.
    // This fixture has no persistent tables and never opens a Paperclip database.
    const result = db.prepare(`
      with heartbeat_runs as (
        select
          value ->> 'id' as id,
          value ->> 'company_id' as company_id,
          value ->> 'agent_id' as agent_id,
          value ->> 'status' as status,
          value ->> 'native_issue_id' as native_issue_id,
          value -> 'context_snapshot' as context_snapshot,
          value ->> 'created_at' as created_at,
          value ->> 'started_at' as started_at,
          value ->> 'finished_at' as finished_at
        from json_each($fixture_runs)
      ), agents as (
        select value ->> 'id' as id, value ->> 'company_id' as company_id
        from json_each($fixture_agents)
      )
      ${query}
    `);
    result.setReturnArrays(true);
    const rows = result.all({
      $fixture_runs: JSON.stringify(runs),
      $fixture_agents: JSON.stringify(agents),
      ...Object.fromEntries(params.map((param, index) => [`$${index + 1}`, param as string | number])),
    });
    return { rows };
  });
  return { select, service: activityService(drizzle(select) as unknown as Db), close: () => db.close() };
}

describe("issue run lineage", () => {
  it("uses one bounded SELECT with exact native-first issue and company identity and no liveness backfill", async () => {
    const { service, select, close } = fixture([
      run("native", issueId, foreignIssueId, { created_at: "2026-01-02T00:00:00.000Z" }),
      run("legacy", null, issueId),
      run("foreign-native", foreignIssueId, issueId),
      run("foreign-context", null, foreignIssueId),
      run("foreign-company", issueId, issueId, { company_id: "company-2", agent_id: "agent-2" }),
      run("mismatched-agent-company", issueId, issueId, { agent_id: "agent-2" }),
    ]);

    try {
      const lineage = await service.runLineageForIssue(companyId, issueId, since);

      expect(lineage).toEqual({
        overflow: false,
        runCount: 2,
        runs: [
          {
            runId: "native", agentId: "agent-1", status: "succeeded",
            nativeIssueId: issueId, contextIssueId: null,
            createdAt: new Date("2026-01-02T00:00:00.000Z"),
            startedAt: new Date(timestamp), finishedAt: new Date(timestamp),
          },
          {
            runId: "legacy", agentId: "agent-1", status: "succeeded",
            nativeIssueId: null, contextIssueId: issueId,
            createdAt: new Date(timestamp), startedAt: new Date(timestamp), finishedAt: new Date(timestamp),
          },
        ],
      });
      expect(select).toHaveBeenCalledTimes(1);
      expect(select.mock.calls[0]?.[0]).toMatch(/ limit \$\d+$/);
      expect(select.mock.calls[0]?.[0]).not.toContain("order by");
      expect(select.mock.calls[0]?.[1]).toEqual([
        companyId, issueId, issueId, timestamp, timestamp, timestamp,
        "succeeded", "failed", "cancelled", "timed_out", "interrupted", 50,
      ]);
    } finally {
      close();
    }
  });

  it("caps only relevant results after excluding 2000 historical terminal rows", async () => {
    const { service, select, close } = fixture([
      ...Array.from({ length: 2000 }, (_, index) => run(`historic-${index}`, issueId, issueId, oldRunTimes)),
      run("old-interrupted", issueId, issueId, { ...oldRunTimes, status: "interrupted" }),
      run("created", issueId, issueId, { started_at: null, finished_at: null }),
      run("started", issueId, issueId, { ...oldRunTimes, started_at: timestamp, finished_at: null }),
      run("finished", null, issueId, { ...oldRunTimes, finished_at: timestamp }),
      ...["queued", "running", "scheduled_retry"].map((status) =>
        run(status, issueId, issueId, { ...oldRunTimes, status, finished_at: null })),
    ]);

    try {
      const lineage = await service.runLineageForIssue(companyId, issueId, since);

      expect(lineage.overflow).toBe(false);
      if (lineage.overflow) throw new Error("Unexpected overflow");
      expect(lineage.runCount).toBe(6);
      expect(lineage.runs.map(({ runId }) => runId).sort()).toEqual([
        "created", "finished", "queued", "running", "scheduled_retry", "started",
      ]);
      expect(select).toHaveBeenCalledTimes(1);
    } finally {
      close();
    }
  });

  it("fails closed on an unrecognized status outside the lookback", async () => {
    const { service, select, close } = fixture([
      run("unknown", issueId, issueId, { ...oldRunTimes, status: "unrecognized-status" }),
    ]);

    try {
      await expect(service.runLineageForIssue(companyId, issueId, since))
        .rejects.toThrow("Issue run lineage contains an unrecognized status");
      expect(select).toHaveBeenCalledTimes(1);
    } finally {
      close();
    }
  });

  it.each([0, 49, 50, 75])("reports complete lineage or overflow for %i matching rows", async (count) => {
    const { service, select, close } = fixture(
      Array.from({ length: count }, (_, index) => run(`run-${index}`, issueId, issueId)),
    );

    try {
      const lineage = await service.runLineageForIssue(companyId, issueId, since);

      if (count < 50) {
        expect(lineage).toEqual({ overflow: false, runCount: count, runs: expect.any(Array) });
        if (lineage.overflow) throw new Error("Unexpected overflow");
        expect(lineage.runs).toHaveLength(count);
      } else {
        expect(lineage).toEqual({ overflow: true });
      }
      expect(select).toHaveBeenCalledTimes(1);
      expect(select.mock.calls[0]?.[1].at(-1)).toBe(50);
    } finally {
      close();
    }
  });
});
