import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Env } from "../../env.js";
import { prisma } from "../../lib/prisma.js";
import { requireAdmin } from "../auth/require-admin.js";
import { requireCsrf } from "../auth/auth.routes.js";
import { createMailer } from "../emails/mailer.js";
import {
  createPlanSchema,
  listPlansQuerySchema,
  removeComponentSchema,
  updatePlanDraftSchema,
} from "./plans.schemas.js";
import { PlansService } from "./plans.service.js";

export const plansRoutes: FastifyPluginAsync<{ env: Env }> = async (app, opts) => {
  const service = new PlansService(prisma);
  const mailer = createMailer(opts.env);

  app.get("/admin/plans", { preHandler: requireAdmin }, async (request) =>
    service.list(listPlansQuerySchema.parse(request.query)),
  );

  app.get("/admin/plans/:id", { preHandler: requireAdmin }, async (request) =>
    service.getById((request.params as { id: string }).id),
  );

  app.post(
    "/admin/plans",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) => {
      const body = createPlanSchema.parse(request.body);
      return service.create(request.authUser!.id, body);
    },
  );

  app.patch(
    "/admin/plans/:id",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) => {
      const body = updatePlanDraftSchema.parse(request.body);
      return service.updateDraft(request.authUser!.id, (request.params as { id: string }).id, body);
    },
  );

  app.patch(
    "/admin/plans/:id/entries/:entryId/manager",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) => {
      const { id, entryId } = request.params as { id: string; entryId: string };
      const body = z.object({ managerId: z.string().cuid() }).parse(request.body);
      return service.reassignEntryManager(request.authUser!.id, id, entryId, body.managerId);
    },
  );

  app.post(
    "/admin/plans/:id/components/:type/remove",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) => {
      const { id, type } = request.params as { id: string; type: string };
      const body = removeComponentSchema.parse(request.body);
      return service.removeComponent(request.authUser!.id, id, {
        type: z.enum(["PROJECTS", "BD", "TECH_PERSONAL", "COP"]).parse(type),
        targetType: body.targetType,
        entries: body.entries,
      });
    },
  );

  app.delete(
    "/admin/plans/:id/entries/:entryId",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) => {
      const { id, entryId } = request.params as { id: string; entryId: string };
      return service.deleteEntry(request.authUser!.id, id, entryId);
    },
  );

  app.post(
    "/admin/plans/:id/lock",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) =>
      service.adminLock(request.authUser!.id, (request.params as { id: string }).id),
  );

  app.post(
    "/admin/plans/:id/unlock",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) =>
      service.adminUnlock(request.authUser!.id, (request.params as { id: string }).id),
  );

  app.post(
    "/admin/plans/:id/reopen",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) =>
      service.reopen(request.authUser!.id, (request.params as { id: string }).id, mailer),
  );

  app.post(
    "/admin/plans/:id/entries/:entryId/reopen-pm-review",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) => {
      const { id, entryId } = request.params as { id: string; entryId: string };
      return service.reopenPmReview(request.authUser!.id, id, entryId, mailer);
    },
  );

  app.post(
    "/admin/plans/:id/reopen-lm-comment",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) =>
      service.reopenLineManagerComment(
        request.authUser!.id,
        (request.params as { id: string }).id,
        mailer,
      ),
  );

  app.delete(
    "/admin/plans/:id",
    {
      preHandler: [
        requireAdmin,
        async (req) => {
          requireCsrf(req);
        },
      ],
    },
    async (request) => service.remove(request.authUser!.id, (request.params as { id: string }).id),
  );

  app.get("/admin/plans/export", { preHandler: requireAdmin }, async (request) => {
    const year = Number((request.query as { year?: string }).year ?? new Date().getFullYear());
    const csv = await service.exportYearCsv(year);
    return { filename: `impact-plans-${year}.csv`, csv };
  });

  app.get("/admin/plans/templates/previous-year", { preHandler: requireAdmin }, async (request) => {
    const query = request.query as { ownerId?: string; year?: string };
    if (!query.ownerId || !query.year) {
      return null;
    }
    return service.previousYearTemplate(query.ownerId, Number(query.year));
  });
};
