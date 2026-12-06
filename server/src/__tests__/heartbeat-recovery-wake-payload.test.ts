import { describe, expect, it } from "vitest";
import {
  isPaperclipRecoveryWakePayload,
  renderPaperclipWakePrompt,
} from "@paperclipai/adapter-utils/server-utils";
import { agents, issueRecoveryActions, type Db } from "@paperclipai/db";
import { buildPaperclipWakePayload } from "../services/heartbeat.js";

const issueId = "issue-1";
const ownerId = "original-owner";
const restoreReason = "issue_recovery_action_restored";
const action = {
  id: "recovery-1",
  sourceIssueId: issueId,
  status: "resolved",
  outcome: "restored",
  ownerType: "board",
  returnOwnerAgentId: ownerId as string | null,
  previousOwnerAgentId: ownerId,
  cause: "stranded_assigned_issue",
  nextAction: "Board operator: review the previous run before restoring the owner.",
  evidence: { failureSummary: "Previous run refused the ordered stage." },
};

async function buildWake({
  recovery = {},
  context = {},
  agentId = ownerId,
}: {
  recovery?: Partial<typeof action>;
  context?: Record<string, unknown>;
  agentId?: string;
} = {}) {
  const row = { ...action, ...recovery };
  const contextSnapshot = Object.freeze({
    issueId,
    taskId: issueId,
    recoveryActionId: action.id,
    wakeReason: restoreReason,
    source: "issue.recovery_action_resolution",
    ...context,
  });
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: async () => table === issueRecoveryActions ? [row]
          : table === agents ? [{ id: ownerId, name: "Original Owner" }] : [],
      }),
    }),
  } as unknown as Db;
  const payload = await buildPaperclipWakePayload({
    db, companyId: "company-1", agentId, contextSnapshot,
    issueSummary: {
      id: issueId, identifier: "EXAMPLE-101", title: "Complete assigned work",
      description: "Complete the open work on this issue.",
      status: "in_progress", priority: "medium", workMode: "standard",
    },
  });
  return { payload, contextSnapshot };
}

describe("recovery instructions in the heartbeat wake payload", () => {
  it("resumes a receipt-only correction after the board restores its original owner", async () => {
    const correction = "Correct the existing requirements receipt using the saved evidence.";
    const executionContinuation = {
      version: 1,
      messages: [{ id: "comment-1", authorType: "agent", body: correction }],
      originCommentIds: [],
      recoveryOutcomes: [],
    };
    const { payload, contextSnapshot } = await buildWake({
      context: { paperclipHarnessCheckedOut: true, executionContinuation },
    });

    expect(payload).toMatchObject({
      reason: restoreReason, checkedOutByHarness: true, comments: [], recovery: null,
    });
    expect(payload?.executionContinuation).toEqual(executionContinuation);
    expect(contextSnapshot).toMatchObject({
      recoveryActionId: action.id, source: "issue.recovery_action_resolution",
    });
    expect(isPaperclipRecoveryWakePayload(payload)).toBe(false);
    const prompt = renderPaperclipWakePrompt(payload, { includeExecutionContract: true });
    expect(prompt).toContain("Execution contract: take concrete action");
    expect(prompt).toContain(correction);
    expect(prompt).not.toContain("Recovery contract:");
    expect(prompt).not.toContain(action.nextAction);
    expect(prompt).not.toContain(action.evidence.failureSummary);
  });

  it("resumes a restored workspace owner with the existing review gate intact", async () => {
    const treeHold = { holdId: "approval-1" };
    const { payload } = await buildWake({
      recovery: {
        cause: "workspace_validation_failed", ownerType: "agent", returnOwnerAgentId: null,
      },
      context: {
        source: "execution_workspace.quarantine_restore", treeHoldInteraction: true,
        activeTreeHold: treeHold,
      },
    });

    expect(payload).toMatchObject({
      reason: restoreReason, recovery: null, treeHoldInteraction: true, activeTreeHold: treeHold,
    });
    expect(isPaperclipRecoveryWakePayload(payload)).toBe(false);
    expect(renderPaperclipWakePrompt(payload)).toContain("the subtree remains paused");
  });

  it.each([
    ["an active recovery worker", {
      agentId: "repair-worker",
      recovery: { status: "active", outcome: "pending" },
      context: { wakeReason: "source_scoped_recovery_action" },
    }],
    ["a restore delivered to another agent", { agentId: "other-agent" }],
    ["a restore referencing a different source issue", { recovery: { sourceIssueId: "issue-2" } }],
    ["a resolved action with a blocked outcome", { recovery: { outcome: "blocked" } }],
    ["an unrelated assignment wake", { context: { wakeReason: "issue_assigned" } }],
  ] as const)("retains existing recovery instructions for %s", async (_label, input) => {
    const { payload } = await buildWake(input);

    expect(payload?.recovery).toMatchObject({
      nextAction: action.nextAction, failureSummary: action.evidence.failureSummary,
    });
    expect(isPaperclipRecoveryWakePayload(payload)).toBe(true);
    expect(renderPaperclipWakePrompt(payload)).toContain("Recovery contract:");
  });
});
