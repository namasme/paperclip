import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, budgetPolicies, companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { agentService } from "../services/agents.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// These tests protect agent removal (DELETE /api/agents/:id). Agent-scoped
// budget policies reference the agent via (scopeType='agent', scopeId) rather
// than a dedicated agentId column, so they are missing from the explicit
// cascade in agent-deletion.ts deleteAgentDependencies and would be orphaned
// after deletion. Upstream creates them at hire (setAgentBudget), so the
// leak is live (STU-12 re-land).
describeEmbeddedPostgres("agentService.remove budget policy cascade", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof agentService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agents-remove-cascade-");
    db = createDb(tempDb.connectionString);
    svc = agentService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(budgetPolicies);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany(): Promise<string> {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name: string): Promise<string> {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name,
      role: "engineer",
      status: "terminated",
      lifecycleState: "terminated",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return agentId;
  }

  async function seedAgentBudgetPolicy(companyId: string, agentId: string): Promise<string> {
    const policyId = randomUUID();
    await db.insert(budgetPolicies).values({
      id: policyId,
      companyId,
      scopeType: "agent",
      scopeId: agentId,
      metric: "billed_cents",
      windowKind: "monthly",
      amount: 500,
    });
    return policyId;
  }

  it("deletes agent-scoped budget policies when the agent is removed", async () => {
    const companyId = await seedCompany();
    const removedAgentId = await seedAgent(companyId, "Removed");
    const keptAgentId = await seedAgent(companyId, "Kept");
    const removedPolicyId = await seedAgentBudgetPolicy(companyId, removedAgentId);
    const keptPolicyId = await seedAgentBudgetPolicy(companyId, keptAgentId);

    const removed = await svc.remove(removedAgentId);
    expect(removed).not.toBeNull();
    expect(removed?.id).toBe(removedAgentId);

    const remainingPolicies = await db
      .select({ id: budgetPolicies.id })
      .from(budgetPolicies)
      .where(eq(budgetPolicies.companyId, companyId));
    expect(remainingPolicies.map((p) => p.id)).toEqual([keptPolicyId]);

    // The removed agent no longer exists.
    const stillThere = await db
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.id, removedAgentId));
    expect(stillThere).toEqual([]);
  });

  it("is scoped: removing one agent never deletes another agent's policies", async () => {
    const companyId = await seedCompany();
    const agentA = await seedAgent(companyId, "A");
    const agentB = await seedAgent(companyId, "B");
    const policyA = await seedAgentBudgetPolicy(companyId, agentA);
    const policyB = await seedAgentBudgetPolicy(companyId, agentB);
    // Also seed a company-scoped policy to ensure agent removal leaves non-agent scopes alone.
    const companyPolicyId = randomUUID();
    await db.insert(budgetPolicies).values({
      id: companyPolicyId,
      companyId,
      scopeType: "company",
      scopeId: companyId,
      metric: "billed_cents",
      windowKind: "monthly",
      amount: 10_000,
    });

    await svc.remove(agentA);

    const remaining = await db
      .select({ id: budgetPolicies.id })
      .from(budgetPolicies)
      .where(eq(budgetPolicies.companyId, companyId));
    expect(remaining.map((p) => p.id).sort()).toEqual([companyPolicyId, policyB].sort());
    expect(remaining).not.toContainEqual({ id: policyA });
  });

  it("returns null when removing a nonexistent agent", async () => {
    await seedCompany();
    const result = await svc.remove(randomUUID());
    expect(result).toBeNull();
  });
});
