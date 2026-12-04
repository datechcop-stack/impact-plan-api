import type { ComponentType, Prisma, PrismaClient } from "@prisma/client";
import { applyTransition, isReviewStage } from "../../domain/lifecycle.js";
import {
  assertObjectivesValid,
  entryObjectivesInclude,
  objectivesCreateData,
  type ObjectiveInput,
} from "../../domain/objectives.js";
import {
  assertObjectivesValidForDraft,
  componentsForOwner,
  entriesForDraftSave,
  type DraftEntryInput,
} from "../../domain/plan-component-template.js";
import { computePlanScore, validateWeights } from "../../domain/scoring.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import type { Mailer } from "../emails/mailer.js";
import { emailDistinct, firstName, reviewStepEmailHtml } from "../emails/mailer.js";
import { ARCHIVE_TX_OPTIONS, archiveEntry, archivePlan } from "../archive/archive.js";
import { enrollPlanInOpenYearEndWindow } from "../review-cycle/enroll-plan.js";

type ComponentInput = {
  type: ComponentType;
  enabled: boolean;
  weight: number;
};

type EntryInput = {
  type: ComponentType;
  title: string;
  objectives: ObjectiveInput[];
  managerId: string;
  dueDate: string;
};

function validateEntriesForLock(entries: EntryInput[]) {
  if (entries.length === 0) {
    throw badRequest("Add at least one plan entry before locking.");
  }
  for (const entry of entries) {
    const objectivesError = assertObjectivesValid(entry.objectives);
    if (objectivesError) {
      throw badRequest(objectivesError);
    }
    if (
      entry.objectives.some(
        (objective) =>
          objective.text.trim() === "Draft objective" ||
          objective.successCriteria.some((c) => c.text.trim() === "To be completed"),
      )
    ) {
      throw badRequest("Complete every objective and success criterion before locking.");
    }
  }
}

function validateEntriesForDraft(entries: EntryInput[], strictObjectives: boolean) {
  for (const entry of entries) {
    if (strictObjectives) {
      const objectivesError = assertObjectivesValid(entry.objectives);
      if (objectivesError) {
        throw badRequest(objectivesError);
      }
      continue;
    }
    const objectivesError = assertObjectivesValidForDraft(entry.objectives);
    if (objectivesError) {
      throw badRequest(objectivesError);
    }
  }
}

export class PlansService {
  constructor(private readonly db: PrismaClient) {}

  async list(query: {
    year?: number;
    q?: string;
    status?: string;
    page: number;
    pageSize: number;
  }) {
    const year = query.year ?? new Date().getFullYear();
    const baseWhere = {
      year,
      ...(query.q
        ? {
            owner: {
              OR: [
                { fullName: { contains: query.q, mode: "insensitive" as const } },
                { email: { contains: query.q, mode: "insensitive" as const } },
              ],
            },
          }
        : {}),
    };
    const where = {
      ...baseWhere,
      ...(query.status ? { status: query.status as never } : {}),
    };

    const [total, plans, statusGroups] = await Promise.all([
      this.db.plan.count({ where }),
      this.db.plan.findMany({
        where,
        include: {
          owner: { select: { id: true, fullName: true, email: true, jobTitle: true } },
          components: true,
          _count: { select: { editRequests: true } },
        },
        orderBy: { updatedAt: "desc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.db.plan.groupBy({ by: ["status"], where: baseWhere, _count: { _all: true } }),
    ]);

    const statusCounts: Record<string, number> = {};
    for (const group of statusGroups) {
      statusCounts[group.status] = group._count._all;
    }

    return {
      total,
      page: query.page,
      pageSize: query.pageSize,
      counts: {
        all: statusGroups.reduce((sum, group) => sum + group._count._all, 0),
        byStatus: statusCounts,
      },
      items: plans.map((plan) => ({
        id: plan.id,
        year: plan.year,
        status: plan.status,
        owner: plan.owner,
        components: plan.components,
        createdAt: plan.createdAt.toISOString(),
        updatedAt: plan.updatedAt.toISOString(),
      })),
    };
  }

  async getById(id: string) {
    const plan = await this.db.plan.findUnique({
      where: { id },
      include: {
        owner: {
          select: {
            id: true,
            fullName: true,
            email: true,
            jobTitle: true,
            lineManager: { select: { fullName: true } },
          },
        },
        components: {
          include: {
            entries: {
              include: {
                manager: { select: { id: true, fullName: true } },
                selfAssessment: true,
                pmReview: { include: { reviewer: { select: { id: true, fullName: true } } } },
                ...entryObjectivesInclude,
              },
              orderBy: { sortOrder: "asc" },
            },
          },
        },
        changeLogs: {
          take: 20,
          orderBy: { createdAt: "desc" },
          include: { actor: { select: { fullName: true } } },
        },
      },
    });
    if (!plan) {
      throw notFound("Plan not found.");
    }
    return plan;
  }

  async create(
    actorId: string,
    input: {
      ownerId: string;
      year: number;
      components?: ComponentInput[];
      entries: DraftEntryInput[] | EntryInput[];
      lock: boolean;
    },
  ) {
    const owner = await this.db.user.findUnique({ where: { id: input.ownerId } });
    if (!owner) {
      throw notFound("Owner not found.");
    }

    const components = componentsForOwner(owner.planComponentTemplate, input.components);
    const weightCheck = validateWeights(components);
    if (!weightCheck.ok) {
      throw badRequest(`Active component weights must total 100 (got ${weightCheck.total}).`);
    }

    const normalizedEntries = entriesForDraftSave(
      input.entries as DraftEntryInput[],
      input.year,
      input.ownerId,
    );

    const existing = await this.db.plan.findUnique({
      where: { ownerId_year: { ownerId: input.ownerId, year: input.year } },
    });
    if (existing) {
      throw conflict("A plan already exists for this user and year.");
    }

    for (const entry of normalizedEntries) {
      if (entry.managerId === input.ownerId) {
        throw badRequest("Tagged manager cannot be the plan owner.");
      }
    }
    if (input.lock) {
      validateEntriesForLock(normalizedEntries);
    } else {
      validateEntriesForDraft(normalizedEntries, false);
    }

    const status = input.lock ? applyTransition("DRAFT", "LOCK") : "DRAFT";

    const plan = await this.db.$transaction(async (tx) => {
      const created = await tx.plan.create({
        data: {
          ownerId: input.ownerId,
          year: input.year,
          status,
          createdById: actorId,
          components: {
            create: components.map((component) => ({
              type: component.type,
              enabled: component.enabled,
              weight: component.enabled ? component.weight : 0,
              lockState: "LOCKED",
            })),
          },
        },
        include: { components: true },
      });

      const componentByType = new Map(created.components.map((c) => [c.type, c]));
      for (const [index, entry] of normalizedEntries.entries()) {
        const component = componentByType.get(entry.type);
        if (!component || !component.enabled) {
          throw badRequest(`Component ${entry.type} is not enabled.`);
        }
        const objectives = input.lock
          ? entry.objectives
          : entry.objectives.length > 0 &&
              assertObjectivesValidForDraft(entry.objectives) === null &&
              entry.objectives.some((o) => o.text.trim())
            ? entry.objectives.filter((o) => o.text.trim())
            : [{ text: "Draft objective", successCriteria: [{ text: "To be completed" }] }];
        await tx.planEntry.create({
          data: {
            componentId: component.id,
            title: entry.title,
            managerId: entry.managerId,
            dueDate: new Date(entry.dueDate),
            sortOrder: index,
            objectives: objectivesCreateData(objectives),
          },
        });
      }

      await tx.changeLog.create({
        data: {
          planId: created.id,
          actorId,
          action: input.lock ? "PLAN_CREATED_AND_LOCKED" : "PLAN_DRAFT_CREATED",
          metadata: { ownerId: input.ownerId, year: input.year },
        },
      });

      return created;
    });

    if (input.lock) {
      await enrollPlanInOpenYearEndWindow(this.db, plan.id, actorId);
    }

    return this.getById(plan.id);
  }

  async updateDraft(
    actorId: string,
    planId: string,
    input: { components?: ComponentInput[]; entries?: DraftEntryInput[] },
  ) {
    const plan = await this.db.plan.findUnique({
      where: { id: planId },
      include: { components: true },
    });
    if (!plan) {
      throw notFound("Plan not found.");
    }
    if (plan.status !== "DRAFT") {
      throw badRequest("Only draft plans can be edited in the wizard.");
    }

    if (input.components) {
      const weightCheck = validateWeights(input.components);
      if (!weightCheck.ok) {
        throw badRequest(`Active component weights must total 100 (got ${weightCheck.total}).`);
      }
    }

    await this.db.$transaction(async (tx) => {
      if (input.components) {
        for (const component of input.components) {
          await tx.planComponent.update({
            where: { planId_type: { planId, type: component.type } },
            data: {
              enabled: component.enabled,
              weight: component.enabled ? component.weight : 0,
            },
          });
        }
      }

      if (input.entries) {
        const normalizedEntries = entriesForDraftSave(input.entries, plan.year, plan.ownerId);
        validateEntriesForDraft(normalizedEntries, false);
        const components = await tx.planComponent.findMany({ where: { planId } });
        await tx.planEntry.deleteMany({
          where: { componentId: { in: components.map((c) => c.id) } },
        });
        const byType = new Map(components.map((c) => [c.type, c]));
        for (const [index, entry] of normalizedEntries.entries()) {
          if (entry.managerId === plan.ownerId) {
            throw badRequest("Tagged manager cannot be the plan owner.");
          }
          const component = byType.get(entry.type);
          if (!component?.enabled) {
            throw badRequest(`Component ${entry.type} is not enabled.`);
          }
          const objectives =
            entry.objectives.length > 0 &&
            assertObjectivesValidForDraft(entry.objectives) === null &&
            entry.objectives.some((o) => o.text.trim())
              ? entry.objectives.filter((o) => o.text.trim())
              : [{ text: "Draft objective", successCriteria: [{ text: "To be completed" }] }];
          await tx.planEntry.create({
            data: {
              componentId: component.id,
              title: entry.title,
              managerId: entry.managerId,
              dueDate: new Date(entry.dueDate),
              sortOrder: index,
              objectives: objectivesCreateData(objectives as ObjectiveInput[]),
            },
          });
        }
      }

      await tx.changeLog.create({
        data: {
          planId,
          actorId,
          action: "PLAN_DRAFT_UPDATED",
        },
      });
    });

    return this.getById(planId);
  }

  /**
   * Delete one project (plan entry) at any stage, including after it was submitted, scored or
   * finalized. A full copy is archived first. For a finalized plan the final score is
   * recalculated from the remaining entries (null if a section is left with no scored entry).
   */
  async deleteEntry(actorId: string, planId: string, entryId: string) {
    const entry = await this.db.planEntry.findFirst({
      where: { id: entryId, component: { planId } },
      select: { id: true, title: true, component: { select: { type: true } } },
    });
    if (!entry) {
      throw notFound("Entry not found.");
    }

    await this.db.$transaction(async (tx) => {
      const archived = await archiveEntry(tx, actorId, entryId);
      await tx.planEntry.delete({ where: { id: entryId } });

      const { status: planStatus, finalScore } = await recomputeFinalScoreIfFinalized(tx, planId);

      await tx.changeLog.create({
        data: {
          planId,
          actorId,
          action: "ENTRY_DELETED",
          metadata: {
            entryId,
            title: entry.title,
            componentType: entry.component.type,
            planStatus,
            archiveId: archived?.id ?? null,
            ...(finalScore !== undefined ? { finalScore } : {}),
          },
        },
      });
    }, ARCHIVE_TX_OPTIONS);

    return this.getById(planId);
  }

  /**
   * Remove a section (e.g. BD) that was assigned by mistake. Its weight moves to another active
   * section so weights still total 100. Its projects either move to that section with their
   * self-assessments and PM scores, or are deleted (each archived first).
   */
  async removeComponent(
    actorId: string,
    planId: string,
    input: { type: ComponentType; targetType: ComponentType; entries: "MOVE" | "DELETE" },
  ) {
    if (input.type === input.targetType) {
      throw badRequest("Choose a different section to receive the weight.");
    }
    const plan = await this.db.plan.findUnique({
      where: { id: planId },
      include: { components: { include: { entries: { select: { id: true } } } } },
    });
    if (!plan) {
      throw notFound("Plan not found.");
    }
    const source = plan.components.find((c) => c.type === input.type);
    const target = plan.components.find((c) => c.type === input.targetType);
    if (!source || !source.enabled) {
      throw badRequest("That section is not active on this plan.");
    }
    if (!target || !target.enabled) {
      throw badRequest("The section receiving the weight must be active on this plan.");
    }

    const entryIds = source.entries.map((entry) => entry.id);
    await this.db.$transaction(async (tx) => {
      const archiveIds: string[] = [];
      if (input.entries === "MOVE") {
        const lastSort = await tx.planEntry.aggregate({
          where: { componentId: target.id },
          _max: { sortOrder: true },
        });
        const offset = (lastSort._max.sortOrder ?? -1) + 1;
        for (const [index, entryId] of entryIds.entries()) {
          await tx.planEntry.update({
            where: { id: entryId },
            data: { componentId: target.id, sortOrder: offset + index },
          });
        }
      } else {
        for (const entryId of entryIds) {
          const archived = await archiveEntry(tx, actorId, entryId);
          if (archived) archiveIds.push(archived.id);
        }
        await tx.planEntry.deleteMany({ where: { id: { in: entryIds } } });
      }

      await tx.planComponent.update({
        where: { id: source.id },
        data: { enabled: false, weight: 0 },
      });
      await tx.planComponent.update({
        where: { id: target.id },
        data: { weight: target.weight + source.weight },
      });

      const { finalScore } = await recomputeFinalScoreIfFinalized(tx, planId);
      await tx.changeLog.create({
        data: {
          planId,
          actorId,
          action: "COMPONENT_REMOVED",
          metadata: {
            componentType: source.type,
            weight: source.weight,
            weightMovedTo: target.type,
            targetWeightBefore: target.weight,
            targetWeightAfter: target.weight + source.weight,
            entries: input.entries,
            entryIds,
            archiveIds,
            planStatus: plan.status,
            ...(finalScore !== undefined ? { finalScore } : {}),
          },
        },
      });
    }, ARCHIVE_TX_OPTIONS);

    return this.getById(planId);
  }

  async reassignEntryManager(actorId: string, planId: string, entryId: string, managerId: string) {
    const plan = await this.db.plan.findUnique({ where: { id: planId } });
    if (!plan) {
      throw notFound("Plan not found.");
    }
    if (managerId === plan.ownerId) {
      throw badRequest("Tagged manager cannot be the plan owner.");
    }
    const manager = await this.db.user.findUnique({ where: { id: managerId } });
    if (!manager || manager.status === "DISABLED") {
      throw badRequest("Manager not found.");
    }
    const entry = await this.db.planEntry.findFirst({
      where: { id: entryId, component: { planId } },
    });
    if (!entry) {
      throw notFound("Entry not found.");
    }
    await this.db.$transaction([
      this.db.planEntry.update({
        where: { id: entryId },
        data: { managerId },
      }),
      this.db.changeLog.create({
        data: {
          planId,
          actorId,
          action: "ENTRY_MANAGER_REASSIGNED",
          metadata: { entryId, managerId },
        },
      }),
    ]);
    return this.getById(planId);
  }

  async lock(actorId: string, planId: string) {
    const plan = await this.db.plan.findUnique({
      where: { id: planId },
      include: {
        components: {
          include: {
            entries: {
              include: {
                objectives: { include: { successCriteria: true } },
              },
            },
          },
        },
      },
    });
    if (!plan) {
      throw notFound("Plan not found.");
    }
    const lockEntries = plan.components
      .filter((c) => c.enabled)
      .flatMap((c) =>
        c.entries.map((entry) => ({
          type: c.type,
          title: entry.title,
          managerId: entry.managerId,
          dueDate: entry.dueDate.toISOString().slice(0, 10),
          objectives: entry.objectives.map((objective) => ({
            text: objective.text,
            successCriteria: objective.successCriteria.map((criterion) => ({
              text: criterion.text,
            })),
          })),
        })),
      );
    validateEntriesForLock(lockEntries);
    const next = applyTransition(plan.status, "LOCK");
    await this.db.$transaction([
      this.db.plan.update({ where: { id: planId }, data: { status: next } }),
      this.db.changeLog.create({
        data: { planId, actorId, action: "PLAN_LOCKED" },
      }),
    ]);
    await enrollPlanInOpenYearEndWindow(this.db, planId, actorId);
    return this.getById(planId);
  }

  /**
   * Admin unlock, no edit request needed.
   * - Locked / partly unlocked: the whole plan moves to UNLOCKED (same as approving a request).
   * - Review open, in review, finalized: the stage is kept and `adminUnlocked` is set, so the
   *   owner can edit goals and self-assessment at that stage until an admin locks it again.
   */
  async adminUnlock(actorId: string, planId: string) {
    const plan = await this.db.plan.findUnique({ where: { id: planId } });
    if (!plan) {
      throw notFound("Plan not found.");
    }
    if (plan.status === "DRAFT") {
      throw badRequest("Draft plans are already editable by the owner.");
    }
    if (plan.status === "UNLOCKED" || plan.adminUnlocked) {
      throw badRequest("This plan is already unlocked.");
    }

    const keepStage = isReviewStage(plan.status);
    const nextStatus = keepStage ? plan.status : applyTransition(plan.status, "UNLOCK_WHOLE");

    await this.db.$transaction(async (tx) => {
      await tx.plan.update({
        where: { id: planId },
        data: { status: nextStatus, adminUnlocked: keepStage },
      });
      await tx.planComponent.updateMany({
        where: { planId, enabled: true },
        data: { lockState: "UNLOCKED" },
      });
      await tx.editRequest.updateMany({
        where: { planId, status: "PENDING" },
        data: { status: "UNLOCKED", decidedById: actorId, decidedAt: new Date() },
      });
      await tx.changeLog.create({
        data: {
          planId,
          actorId,
          action: "PLAN_UNLOCKED_BY_ADMIN",
          metadata: { fromStatus: plan.status, keptStage: keepStage },
        },
      });
    });
    return this.getById(planId);
  }

  /**
   * Admin lock. Drafts are validated and locked for the year; plans an admin (or an approved
   * edit request) unlocked go back to locked at their current stage.
   */
  async adminLock(actorId: string, planId: string) {
    const plan = await this.db.plan.findUnique({ where: { id: planId } });
    if (!plan) {
      throw notFound("Plan not found.");
    }
    if (plan.status === "DRAFT") {
      return this.lock(actorId, planId);
    }

    const relockStatus = plan.status === "UNLOCKED" || plan.status === "PARTLY_UNLOCKED";
    if (!relockStatus && !plan.adminUnlocked) {
      throw badRequest("This plan is already locked.");
    }

    await this.db.$transaction(async (tx) => {
      await tx.plan.update({
        where: { id: planId },
        data: {
          status: relockStatus ? applyTransition(plan.status, "RELOCK") : plan.status,
          adminUnlocked: false,
        },
      });
      await tx.planComponent.updateMany({ where: { planId }, data: { lockState: "LOCKED" } });
      await tx.editRequest.updateMany({
        where: { planId, status: "UNLOCKED" },
        data: { status: "COMPLETED" },
      });
      await tx.changeLog.create({
        data: {
          planId,
          actorId,
          action: "PLAN_LOCKED_BY_ADMIN",
          metadata: { status: plan.status },
        },
      });
    });
    if (relockStatus) {
      await enrollPlanInOpenYearEndWindow(this.db, planId, actorId);
    }
    return this.getById(planId);
  }

  async reopen(actorId: string, planId: string, mailer?: Mailer) {
    const plan = await this.db.plan.findUnique({
      where: { id: planId },
      include: {
        owner: {
          select: {
            fullName: true,
            email: true,
            lineManager: { select: { fullName: true, email: true } },
          },
        },
        components: {
          where: { enabled: true },
          include: {
            entries: {
              include: { manager: { select: { fullName: true, email: true } } },
            },
          },
        },
      },
    });
    if (!plan) {
      throw notFound("Plan not found.");
    }
    if (plan.status !== "FINALIZED") {
      throw badRequest("Only a finalized plan can be reopened for review.");
    }

    const next = applyTransition(plan.status, "REOPEN");
    await this.db.$transaction([
      this.db.plan.update({
        where: { id: plan.id },
        data: {
          status: next,
          revisionOpen: true,
          employeeFeedbackAt: null,
        },
      }),
      this.db.changeLog.create({
        data: {
          planId: plan.id,
          actorId,
          action: "PLAN_REOPENED",
          metadata: { year: plan.year },
        },
      }),
    ]);

    if (mailer) {
      const managers = plan.components.flatMap((component) =>
        component.entries.map((entry) => entry.manager),
      );
      await emailDistinct(mailer, managers, (manager) => ({
        subject: `Update scores · ${plan.owner.fullName} · Impact Plan ${plan.year}`,
        html: reviewStepEmailHtml({
          firstName: firstName(manager.fullName),
          heading: "A finalized plan was reopened",
          paragraphs: [
            `An administrator reopened ${plan.owner.fullName}'s Impact Plan ${plan.year} for review.`,
            "You can update your scores and comments on the entries where you are the tagged manager.",
          ],
        }),
        text: `${plan.owner.fullName}'s Impact Plan ${plan.year} was reopened. Update your scores and comments.`,
      }));
      if (plan.owner.lineManager) {
        const lineManager = plan.owner.lineManager;
        await emailDistinct(mailer, [lineManager], () => ({
          subject: `Update final review · ${plan.owner.fullName} · Impact Plan ${plan.year}`,
          html: reviewStepEmailHtml({
            firstName: firstName(lineManager.fullName),
            heading: "A finalized plan was reopened",
            paragraphs: [
              `An administrator reopened ${plan.owner.fullName}'s Impact Plan ${plan.year} for review.`,
              "You can update the overall comment and recommendation, then finalize again.",
            ],
          }),
          text: `${plan.owner.fullName}'s Impact Plan ${plan.year} was reopened. Update your comment and recommendation, then finalize again.`,
        }));
      }
    }

    return this.getById(planId);
  }

  /**
   * Send one submitted PM review back to the PM. The score and comment are kept as a draft so
   * the PM can edit and resubmit. A finalized plan returns to "In review" so the line manager
   * finalizes again with the updated score.
   */
  async reopenPmReview(actorId: string, planId: string, entryId: string, mailer?: Mailer) {
    const entry = await this.db.planEntry.findFirst({
      where: { id: entryId, component: { planId } },
      include: {
        pmReview: { include: { reviewer: { select: { fullName: true, email: true } } } },
        component: {
          include: {
            plan: { include: { owner: { select: { fullName: true } } } },
          },
        },
      },
    });
    if (!entry) {
      throw notFound("Entry not found.");
    }
    if (!entry.pmReview || entry.pmReview.status !== "REVIEWED") {
      throw badRequest("Only a submitted PM review can be reopened.");
    }
    const plan = entry.component.plan;
    if (!["LOCKED", "IN_REVIEW", "FINALIZED"].includes(plan.status)) {
      throw badRequest(
        "A PM review can be reopened during goal review, PM scoring, or after the plan is finalized.",
      );
    }

    await this.db.$transaction(async (tx) => {
      await tx.pmReview.update({
        where: { entryId },
        data: { status: "DRAFT", reopenedAt: new Date() },
      });
      if (plan.status === "FINALIZED") {
        await tx.plan.update({
          where: { id: plan.id },
          data: { status: applyTransition(plan.status, "REOPEN"), employeeFeedbackAt: null },
        });
      }
      await tx.changeLog.create({
        data: {
          planId: plan.id,
          actorId,
          action: "PM_REVIEW_REOPENED",
          metadata: { entryId, reviewerId: entry.pmReview!.reviewerId, planStatus: plan.status },
        },
      });
    });

    if (mailer) {
      const reviewer = entry.pmReview.reviewer;
      await emailDistinct(mailer, [reviewer], () => ({
        subject: `Review reopened · ${plan.owner.fullName} · ${entry.title}`,
        html: reviewStepEmailHtml({
          firstName: firstName(reviewer.fullName),
          heading: "An administrator reopened your review",
          paragraphs: [
            `Your review of "${entry.title}" on ${plan.owner.fullName}'s Impact Plan ${plan.year} is open for editing again.`,
            "Update your score and comment, then resubmit.",
          ],
        }),
        text: `Your review of "${entry.title}" on ${plan.owner.fullName}'s Impact Plan ${plan.year} was reopened. Update it and resubmit.`,
      }));
    }

    return this.getById(planId);
  }

  /**
   * Reopen the line manager's comment on a finalized plan. The plan returns to "In review"
   * with PM scores untouched, so the line manager can edit the comment and finalize again.
   */
  async reopenLineManagerComment(actorId: string, planId: string, mailer?: Mailer) {
    const plan = await this.db.plan.findUnique({
      where: { id: planId },
      include: {
        owner: {
          select: { fullName: true, lineManager: { select: { fullName: true, email: true } } },
        },
      },
    });
    if (!plan) {
      throw notFound("Plan not found.");
    }
    if (plan.status !== "FINALIZED") {
      throw badRequest("The line manager comment can be reopened once the plan is finalized.");
    }

    await this.db.$transaction([
      this.db.plan.update({
        where: { id: planId },
        data: {
          status: applyTransition(plan.status, "REOPEN"),
          lmCommentReopenedAt: new Date(),
          employeeFeedbackAt: null,
        },
      }),
      this.db.changeLog.create({
        data: { planId, actorId, action: "LM_COMMENT_REOPENED", metadata: { year: plan.year } },
      }),
    ]);

    const lineManager = plan.owner.lineManager;
    if (mailer && lineManager) {
      await emailDistinct(mailer, [lineManager], () => ({
        subject: `Comment reopened · ${plan.owner.fullName} · Impact Plan ${plan.year}`,
        html: reviewStepEmailHtml({
          firstName: firstName(lineManager.fullName),
          heading: "An administrator reopened your comment",
          paragraphs: [
            `Your comment on ${plan.owner.fullName}'s Impact Plan ${plan.year} is open for editing again.`,
            "Update the comment or recommendation, then finalize the plan again.",
          ],
        }),
        text: `Your comment on ${plan.owner.fullName}'s Impact Plan ${plan.year} was reopened. Update it and finalize again.`,
      }));
    }

    return this.getById(planId);
  }

  async exportYearCsv(year: number): Promise<string> {
    const plans = await this.db.plan.findMany({
      where: { year },
      include: {
        owner: { select: { fullName: true, email: true, jobTitle: true } },
        components: {
          include: {
            entries: {
              include: {
                manager: { select: { fullName: true } },
                selfAssessment: true,
                pmReview: true,
                objectives: { include: { successCriteria: true } },
              },
            },
          },
        },
      },
      orderBy: { owner: { fullName: "asc" } },
    });

    const escape = (value: string) => `"${value.replaceAll('"', '""')}"`;
    const rows = [
      [
        "Staff",
        "Email",
        "Job title",
        "Plan status",
        "Final score",
        "Line manager comment",
        "Recommendation",
        "Component",
        "Entry title",
        "PM",
        "PM score",
        "PM comment",
        "Self-assessment result",
      ].join(","),
    ];

    for (const plan of plans) {
      for (const component of plan.components.filter((c) => c.enabled)) {
        for (const entry of component.entries) {
          rows.push(
            [
              escape(plan.owner.fullName),
              escape(plan.owner.email),
              escape(plan.owner.jobTitle ?? ""),
              plan.status,
              plan.finalScore?.toString() ?? "",
              escape(plan.lineManagerComment ?? ""),
              escape(plan.recommendation ?? ""),
              component.type,
              escape(entry.title),
              escape(entry.manager.fullName),
              entry.pmReview?.score?.toString() ?? "",
              escape(entry.pmReview?.comment ?? ""),
              entry.selfAssessment?.result ?? "",
            ].join(","),
          );
        }
      }
    }

    return rows.join("\n");
  }

  async remove(actorId: string, planId: string) {
    const plan = await this.db.plan.findUnique({
      where: { id: planId },
      select: { id: true, year: true, ownerId: true, status: true },
    });
    if (!plan) {
      throw notFound("Plan not found.");
    }

    await this.db.$transaction(async (tx) => {
      const archived = await archivePlan(tx, actorId, plan.id, "PLAN_DELETED");
      await tx.changeLog.create({
        data: {
          actorId,
          action: "PLAN_DELETED",
          metadata: {
            planId: plan.id,
            ownerId: plan.ownerId,
            year: plan.year,
            status: plan.status,
            archiveId: archived?.id ?? null,
          },
        },
      });
      await tx.plan.delete({ where: { id: planId } });
    }, ARCHIVE_TX_OPTIONS);

    return { ok: true };
  }

  async previousYearTemplate(ownerId: string, year: number) {
    const previous = await this.db.plan.findUnique({
      where: { ownerId_year: { ownerId, year: year - 1 } },
      include: { components: true },
    });
    if (!previous) {
      return null;
    }
    return previous.components.map((c) => ({
      type: c.type,
      enabled: c.enabled,
      weight: c.weight,
    }));
  }
}

/**
 * For a finalized plan, recalculate the stored final score from the active sections and their
 * PM scores (null when a section has no scored project). Other stages compute it live.
 */
async function recomputeFinalScoreIfFinalized(tx: Prisma.TransactionClient, planId: string) {
  const plan = await tx.plan.findUniqueOrThrow({
    where: { id: planId },
    include: { components: { include: { entries: { include: { pmReview: true } } } } },
  });
  if (plan.status !== "FINALIZED") {
    return { status: plan.status, finalScore: undefined };
  }
  const score = computePlanScore(
    plan.components.map((c) => ({ type: c.type, weight: c.weight, enabled: c.enabled })),
    plan.components.flatMap((c) =>
      c.entries
        .filter((e) => e.pmReview?.status === "REVIEWED" && e.pmReview.score != null)
        .map((e) => ({ componentType: c.type, score: e.pmReview!.score! })),
    ),
  );
  const finalScore = score.isComplete ? score.finalScore : null;
  await tx.plan.update({ where: { id: planId }, data: { finalScore } });
  return { status: plan.status, finalScore };
}
