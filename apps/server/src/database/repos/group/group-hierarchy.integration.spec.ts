import { CamelCasePlugin, Kysely } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import postgres = require('postgres');
import type { DbInterface } from '../../types/db.interface';
import { PaginationOptions } from '../../pagination/pagination-options';
import { GroupRepo } from './group.repo';
import { GroupUserRepo } from './group-user.repo';
import { UserRepo } from '../user/user.repo';
import { SpaceMemberRepo } from '../space/space-member.repo';
import { PagePermissionRepo } from '../page/page-permission.repo';

// Runs against a migrated PostgreSQL database, inside a transaction that is
// rolled back. Set GROUP_HIERARCHY_TEST_DATABASE_URL to enable.
const databaseUrl = process.env.GROUP_HIERARCHY_TEST_DATABASE_URL;

class Rollback extends Error {}

const skipCache = { skipCache: true };
const firstPage = () => Object.assign(new PaginationOptions(), { limit: 50 });

type Ctx = {
  db: Kysely<DbInterface>;
  groups: GroupRepo;
  groupUsers: GroupUserRepo;
  spaceMembers: SpaceMemberRepo;
  pagePermissions: PagePermissionRepo;
  workspaceId: string;
};

(databaseUrl ? describe : describe.skip)(
  'group hierarchy (department -> section) in PostgreSQL',
  () => {
    const run = async (body: (ctx: Ctx) => Promise<void>) => {
      const db = new Kysely<DbInterface>({
        dialect: new PostgresJSDialect({
          postgres: postgres(databaseUrl, { max: 1 }),
        }),
        plugins: [new CamelCasePlugin()],
      });
      try {
        await db
          .transaction()
          .execute(async (trx) => {
            const workspace = await trx
              .insertInto('workspaces')
              .values({ name: 'group-hierarchy-test' })
              .returning('id')
              .executeTakeFirstOrThrow();
            const groups = new GroupRepo(trx as any);
            const users = new UserRepo(trx as any);
            await body({
              db: trx as any,
              groups,
              groupUsers: new GroupUserRepo(trx as any, groups, users),
              spaceMembers: new SpaceMemberRepo(trx as any, groups, null, null),
              pagePermissions: new PagePermissionRepo(trx as any, groups, null),
              workspaceId: workspace.id,
            });
            throw new Rollback();
          })
          .catch((err) => {
            if (!(err instanceof Rollback)) throw err;
          });
      } finally {
        await db.destroy();
      }
    };

    const seedUser = (ctx: Ctx, tag: string) =>
      ctx.db
        .insertInto('users')
        .values({
          email: `${tag}@group-hierarchy.test`,
          name: tag,
          workspaceId: ctx.workspaceId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

    const seedGroup = (ctx: Ctx, name: string, parentGroupId?: string) =>
      ctx.db
        .insertInto('groups')
        .values({
          name,
          workspaceId: ctx.workspaceId,
          isDefault: false,
          parentGroupId: parentGroupId ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

    const seedSpace = (ctx: Ctx, name: string) =>
      ctx.db
        .insertInto('spaces')
        .values({
          name,
          slug: `${name}-${Math.random().toString(36).slice(2, 8)}`,
          workspaceId: ctx.workspaceId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

    const join = (ctx: Ctx, userId: string, groupId: string) =>
      ctx.db.insertInto('groupUsers').values({ userId, groupId }).execute();

    const grant = (ctx: Ctx, spaceId: string, groupId: string, role: string) =>
      ctx.db
        .insertInto('spaceMembers')
        .values({ spaceId, groupId, role })
        .execute();

    // Manufacturing (dept) -> Section 1, Section 2 ; Sales (dept)
    const seedOrg = async (ctx: Ctx) => {
      const dept = await seedGroup(ctx, 'Manufacturing');
      const section1 = await seedGroup(ctx, 'Section 1', dept.id);
      const section2 = await seedGroup(ctx, 'Section 2', dept.id);
      const sales = await seedGroup(ctx, 'Sales');
      const inSection1 = await seedUser(ctx, 'in-section-1');
      const inSection2 = await seedUser(ctx, 'in-section-2');
      const inDept = await seedUser(ctx, 'in-dept-only');
      const inSales = await seedUser(ctx, 'in-sales');
      await join(ctx, inSection1.id, section1.id);
      await join(ctx, inSection2.id, section2.id);
      await join(ctx, inDept.id, dept.id);
      await join(ctx, inSales.id, sales.id);
      return {
        dept,
        section1,
        section2,
        sales,
        inSection1,
        inSection2,
        inDept,
        inSales,
      };
    };

    const roles = async (ctx: Ctx, userId: string, spaceId: string) =>
      ((await ctx.spaceMembers.getUserSpaceRoles(userId, spaceId, skipCache)) ??
        []).map((r) => r.role);

    it('a space granted to the department is open to every section under it', async () => {
      await run(async (ctx) => {
        const org = await seedOrg(ctx);
        const space = await seedSpace(ctx, 'dept-space');
        await grant(ctx, space.id, org.dept.id, 'writer');

        expect(await roles(ctx, org.inSection1.id, space.id)).toEqual(['writer']);
        expect(await roles(ctx, org.inSection2.id, space.id)).toEqual(['writer']);
        expect(await roles(ctx, org.inDept.id, space.id)).toEqual(['writer']);
        expect(await roles(ctx, org.inSales.id, space.id)).toEqual([]);

        expect(await ctx.spaceMembers.getUserSpaceIds(org.inSection1.id)).toEqual([
          space.id,
        ]);
        expect(await ctx.spaceMembers.getUserSpaceIds(org.inSales.id)).toEqual([]);
      });
    });

    it('a space granted to one section stays closed to the department and the other sections', async () => {
      await run(async (ctx) => {
        const org = await seedOrg(ctx);
        const space = await seedSpace(ctx, 'section-space');
        await grant(ctx, space.id, org.section1.id, 'reader');

        expect(await roles(ctx, org.inSection1.id, space.id)).toEqual(['reader']);
        expect(await roles(ctx, org.inSection2.id, space.id)).toEqual([]);
        expect(await roles(ctx, org.inDept.id, space.id)).toEqual([]);

        const withAccess = await ctx.spaceMembers.getUserIdsWithSpaceAccess(
          [org.inSection1.id, org.inSection2.id, org.inDept.id],
          space.id,
        );
        expect([...withAccess]).toEqual([org.inSection1.id]);
      });
    });

    it('moving a section to another department moves the inherited access with it', async () => {
      await run(async (ctx) => {
        const org = await seedOrg(ctx);
        const mfgSpace = await seedSpace(ctx, 'mfg');
        const salesSpace = await seedSpace(ctx, 'sales');
        await grant(ctx, mfgSpace.id, org.dept.id, 'writer');
        await grant(ctx, salesSpace.id, org.sales.id, 'reader');

        await ctx.groups.update(
          { parentGroupId: org.sales.id },
          org.section1.id,
          ctx.workspaceId,
        );

        expect(await roles(ctx, org.inSection1.id, mfgSpace.id)).toEqual([]);
        expect(await roles(ctx, org.inSection1.id, salesSpace.id)).toEqual([
          'reader',
        ]);
        expect(await roles(ctx, org.inSection2.id, mfgSpace.id)).toEqual([
          'writer',
        ]);
      });
    });

    it('deleting the department detaches its sections and ends the inherited access', async () => {
      await run(async (ctx) => {
        const org = await seedOrg(ctx);
        const space = await seedSpace(ctx, 'dept-space');
        await grant(ctx, space.id, org.dept.id, 'writer');

        await ctx.groups.delete(org.dept.id, ctx.workspaceId, {});

        expect(await roles(ctx, org.inSection1.id, space.id)).toEqual([]);
        const section = await ctx.groups.findById(
          org.section1.id,
          ctx.workspaceId,
        );
        expect(section.parentGroupId).toBeNull();
      });
    });

    it('rejects a hierarchy that loops back on itself', async () => {
      await run(async (ctx) => {
        const org = await seedOrg(ctx);
        expect(
          await ctx.groups.isSelfOrDescendant(org.dept.id, org.section1.id),
        ).toBe(true);
        expect(
          await ctx.groups.isSelfOrDescendant(org.section1.id, org.dept.id),
        ).toBe(false);

        // last statement of the test: the failure aborts the transaction,
        // which is rolled back straight after
        await expect(
          ctx.db
            .updateTable('groups')
            .set({ parentGroupId: org.section1.id })
            .where('id', '=', org.dept.id)
            .execute(),
        ).rejects.toThrow(/own sub-groups/);
      });
    });

    it('counts and lists a department with the members of its sections, each once', async () => {
      await run(async (ctx) => {
        const org = await seedOrg(ctx);
        // also a direct member of the department: must not be counted twice
        await join(ctx, org.inSection1.id, org.dept.id);

        const dept = await ctx.groups.findById(org.dept.id, ctx.workspaceId, {
          includeMemberCount: true,
        });
        expect(Number((dept as any).memberCount)).toBe(3);

        const section1 = await ctx.groups.findById(
          org.section1.id,
          ctx.workspaceId,
          { includeMemberCount: true },
        );
        expect(Number((section1 as any).memberCount)).toBe(1);
        expect((section1 as any).parentGroupName).toBe('Manufacturing');

        const members = await ctx.groupUsers.getGroupUsersPaginated(
          org.dept.id,
          firstPage(),
        );
        const byName = Object.fromEntries(
          members.items.map((m: any) => [m.name, m]),
        );
        expect(Object.keys(byName).sort()).toEqual([
          'in-dept-only',
          'in-section-1',
          'in-section-2',
        ]);
        expect(byName['in-dept-only'].isDirectMember).toBe(true);
        expect(byName['in-dept-only'].inheritedFromGroupName).toBeNull();
        expect(byName['in-section-2'].isDirectMember).toBe(false);
        expect(byName['in-section-2'].inheritedFromGroupName).toBe('Section 2');
        expect(byName['in-section-1'].isDirectMember).toBe(true);

        expect(
          (await ctx.groupUsers.getUserIdsByGroupId(org.dept.id)).sort(),
        ).toEqual([org.inSection1.id, org.inSection2.id, org.inDept.id].sort());

        expect(
          Number(
            await ctx.groups.countUserGroups(org.inSection2.id, ctx.workspaceId),
          ),
        ).toBe(2);
        expect(
          await ctx.groups.getAncestorIds(org.section1.id, { includeSelf: true }),
        ).toEqual([org.section1.id, org.dept.id]);
      });
    });

    it('a page restricted to the department can be opened by its sections', async () => {
      await run(async (ctx) => {
        const org = await seedOrg(ctx);
        const space = await seedSpace(ctx, 'restricted');
        const page = await ctx.db
          .insertInto('pages')
          .values({
            slugId: Math.random().toString(36).slice(2, 12),
            title: 'restricted page',
            spaceId: space.id,
            workspaceId: ctx.workspaceId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        const access = await ctx.db
          .insertInto('pageAccess')
          .values({
            pageId: page.id,
            workspaceId: ctx.workspaceId,
            spaceId: space.id,
            accessLevel: 'restricted',
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await ctx.db
          .insertInto('pagePermissions')
          .values({
            pageAccessId: access.id,
            groupId: org.dept.id,
            role: 'reader',
          })
          .execute();

        const allowed = await ctx.pagePermissions.getUserIdsWithPageAccess(
          page.id,
          [org.inSection1.id, org.inDept.id, org.inSales.id],
        );
        expect(allowed.sort()).toEqual(
          [org.inSection1.id, org.inDept.id].sort(),
        );

        expect(
          await ctx.pagePermissions.getUserPagePermission(
            org.inSection1.id,
            page.id,
          ),
        ).toEqual({ role: 'reader' });
        expect(
          await ctx.pagePermissions.getUserPagePermission(
            org.inSales.id,
            page.id,
          ),
        ).toBeUndefined();
      });
    });
  },
);
