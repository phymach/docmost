import { CamelCasePlugin, Kysely } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import postgres = require('postgres');
import type { DbInterface } from '@docmost/db/types/db.interface';
import { GroupRepo } from '@docmost/db/repos/group/group.repo';
import { SpaceMemberRepo } from '@docmost/db/repos/space/space-member.repo';
import { DirectorySyncService } from './directory-sync.service';
import { DirectoryEntry } from './directory-sync.plan';

// Runs against a migrated PostgreSQL database, inside a transaction that is
// rolled back. Set GROUP_HIERARCHY_TEST_DATABASE_URL to enable.
const databaseUrl = process.env.GROUP_HIERARCHY_TEST_DATABASE_URL;

class Rollback extends Error {}

type Ctx = {
  db: Kysely<DbInterface>;
  sync: DirectorySyncService;
  groups: GroupRepo;
  spaceMembers: SpaceMemberRepo;
  groupUserService: {
    getGroupAccess: jest.Mock;
    removeWatchersAndFavoritesWithoutAccess: jest.Mock;
    revokeRealtimeAccess: jest.Mock;
  };
  workspaceId: string;
};

(databaseUrl ? describe : describe.skip)(
  'AD/LDAP directory sync in PostgreSQL',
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
              .values({ name: 'directory-sync-test' })
              .returning('id')
              .executeTakeFirstOrThrow();
            const groups = new GroupRepo(trx as any);
            const spaceMembers = new SpaceMemberRepo(
              trx as any,
              groups,
              null,
              null,
            );
            const groupUserService = {
              getGroupAccess: jest.fn(async (groupIds: string[]) => ({
                spaceIds: await spaceMembers.getSpaceIdsByGroupIds(groupIds),
                pageIds: [],
              })),
              removeWatchersAndFavoritesWithoutAccess: jest.fn(),
              revokeRealtimeAccess: jest.fn(),
            };
            const sync = new DirectorySyncService(
              trx as any,
              groups,
              groupUserService as any,
              null,
              null,
            );
            await body({
              db: trx as any,
              sync,
              groups,
              spaceMembers,
              groupUserService,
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

    const seedUser = (ctx: Ctx, email: string) =>
      ctx.db
        .insertInto('users')
        .values({ email, name: email, workspaceId: ctx.workspaceId })
        .returning('id')
        .executeTakeFirstOrThrow();

    // group name -> sorted member emails, direct members only
    const membersByGroup = async (ctx: Ctx) => {
      const rows = await ctx.db
        .selectFrom('groups')
        .leftJoin('groupUsers', 'groupUsers.groupId', 'groups.id')
        .leftJoin('users', 'users.id', 'groupUsers.userId')
        .select(['groups.name', 'users.email'])
        .where('groups.workspaceId', '=', ctx.workspaceId)
        .execute();
      const out: Record<string, string[]> = {};
      for (const row of rows) {
        out[row.name] ??= [];
        if (row.email) out[row.name].push(row.email);
      }
      for (const name of Object.keys(out)) out[name].sort();
      return out;
    };

    const groupByName = (ctx: Ctx, name: string) =>
      ctx.groups.findByName(name, ctx.workspaceId);

    const directory: DirectoryEntry[] = [
      { email: 'amy@corp.io', department: 'Manufacturing', section: 'Section 1' },
      { email: 'BOB@corp.io', department: 'Manufacturing', section: 'Section 2' },
      { email: 'cat@corp.io', department: 'Manufacturing' },
      { email: 'dan@corp.io', department: 'Sales' },
      { email: 'nobody@corp.io', department: 'Sales' },
    ];

    it('creates department and section groups and fills them from the directory', async () => {
      await run(async (ctx) => {
        for (const e of ['amy', 'bob', 'cat', 'dan']) {
          await seedUser(ctx, `${e}@corp.io`);
        }

        const result = await ctx.sync.syncWorkspace(ctx.workspaceId, directory, ctx.db as any);

        expect(result).toMatchObject({
          ran: true,
          directoryEntries: 5,
          matchedUsers: 4,
          unmatchedUsers: 1,
          groupsCreated: 4,
          groupsAdopted: 0,
          membershipsAdded: 4,
          membershipsRemoved: 0,
        });
        expect(await membersByGroup(ctx)).toEqual({
          Manufacturing: ['cat@corp.io'],
          'Manufacturing / Section 1': ['amy@corp.io'],
          'Manufacturing / Section 2': ['bob@corp.io'],
          Sales: ['dan@corp.io'],
        });

        const dept = await groupByName(ctx, 'Manufacturing');
        const section = await groupByName(ctx, 'Manufacturing / Section 1');
        expect(section.parentGroupId).toBe(dept.id);
        expect(section.isExternal).toBe(true);
        expect(section.directoryKey).toBe('section:manufacturing/section 1');
      });
    });

    it('changes nothing when run again on the same directory', async () => {
      await run(async (ctx) => {
        await seedUser(ctx, 'amy@corp.io');
        await ctx.sync.syncWorkspace(ctx.workspaceId, directory, ctx.db as any);
        const again = await ctx.sync.syncWorkspace(ctx.workspaceId, directory, ctx.db as any);

        expect(again).toMatchObject({
          groupsCreated: 0,
          groupsAdopted: 0,
          membershipsAdded: 0,
          membershipsRemoved: 0,
        });
      });
    });

    it('moves a person who changed section and re-checks the access they held', async () => {
      await run(async (ctx) => {
        const amy = await seedUser(ctx, 'amy@corp.io');
        await ctx.sync.syncWorkspace(ctx.workspaceId, directory, ctx.db as any);

        const oldSection = await groupByName(ctx, 'Manufacturing / Section 1');
        const dept = await groupByName(ctx, 'Manufacturing');
        const space = await ctx.db
          .insertInto('spaces')
          .values({ name: 's1', slug: 's1-sync', workspaceId: ctx.workspaceId })
          .returning('id')
          .executeTakeFirstOrThrow();
        await ctx.db
          .insertInto('spaceMembers')
          .values({ spaceId: space.id, groupId: oldSection.id, role: 'writer' })
          .execute();

        const result = await ctx.sync.syncWorkspace(
          ctx.workspaceId,
          [
          { email: 'amy@corp.io', department: 'Sales' },
          ],
          ctx.db as any,
        );

        expect(result).toMatchObject({
          membershipsAdded: 1,
          membershipsRemoved: 1,
        });
        const members = await membersByGroup(ctx);
        expect(members['Manufacturing / Section 1']).toEqual([]);
        expect(members['Sales']).toEqual(['amy@corp.io']);
        expect(
          await ctx.spaceMembers.getUserSpaceRoles(amy.id, space.id, {
            skipCache: true,
          }),
        ).toBeUndefined();

        // the section she left and the department above it
        const calls = ctx.groupUserService.getGroupAccess.mock.calls;
        const checked = calls[calls.length - 1][0];
        expect([...checked].sort()).toEqual([oldSection.id, dept.id].sort());
        expect(
          ctx.groupUserService.removeWatchersAndFavoritesWithoutAccess,
        ).toHaveBeenLastCalledWith([amy.id], [space.id], expect.anything());
        expect(ctx.groupUserService.revokeRealtimeAccess).toHaveBeenLastCalledWith(
          [amy.id],
          { spaceIds: [space.id], pageIds: [] },
        );
      });
    });

    it('never touches groups that were made by hand', async () => {
      await run(async (ctx) => {
        const amy = await seedUser(ctx, 'amy@corp.io');
        const manual = await ctx.db
          .insertInto('groups')
          .values({
            name: 'Project X',
            isDefault: false,
            workspaceId: ctx.workspaceId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await ctx.db
          .insertInto('groupUsers')
          .values({ userId: amy.id, groupId: manual.id })
          .execute();

        await ctx.sync.syncWorkspace(
          ctx.workspaceId,
          [
          { email: 'amy@corp.io', department: 'Sales' },
          ],
          ctx.db as any,
        );
        await ctx.sync.syncWorkspace(
          ctx.workspaceId,
          [
          { email: 'someone-else@corp.io', department: 'Sales' },
          ],
          ctx.db as any,
        );

        const members = await membersByGroup(ctx);
        expect(members['Project X']).toEqual(['amy@corp.io']);
        expect(members['Sales']).toEqual([]);
      });
    });

    it('takes over a hand-made group with the department name, keeping its grants', async () => {
      await run(async (ctx) => {
        const amy = await seedUser(ctx, 'amy@corp.io');
        const stale = await seedUser(ctx, 'stale@corp.io');
        const manual = await ctx.db
          .insertInto('groups')
          .values({
            name: 'sales',
            isDefault: false,
            workspaceId: ctx.workspaceId,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await ctx.db
          .insertInto('groupUsers')
          .values({ userId: stale.id, groupId: manual.id })
          .execute();

        const result = await ctx.sync.syncWorkspace(
          ctx.workspaceId,
          [
          { email: 'amy@corp.io', department: 'Sales' },
          ],
          ctx.db as any,
        );

        expect(result).toMatchObject({ groupsCreated: 0, groupsAdopted: 1 });
        const adopted = await ctx.groups.findById(manual.id, ctx.workspaceId);
        expect(adopted.directoryKey).toBe('dept:sales');
        expect(adopted.name).toBe('sales');
        expect((await membersByGroup(ctx))['sales']).toEqual(['amy@corp.io']);
      });
    });

    it('keeps the name an admin gave a synced group', async () => {
      await run(async (ctx) => {
        await seedUser(ctx, 'amy@corp.io');
        const entries = [{ email: 'amy@corp.io', department: 'Sales' }];
        await ctx.sync.syncWorkspace(ctx.workspaceId, entries, ctx.db as any);
        const group = await groupByName(ctx, 'Sales');
        await ctx.groups.update(
          { name: 'Sales (APAC)' },
          group.id,
          ctx.workspaceId,
        );

        const result = await ctx.sync.syncWorkspace(ctx.workspaceId, entries, ctx.db as any);

        expect(result.groupsCreated).toBe(0);
        expect(await membersByGroup(ctx)).toEqual({
          'Sales (APAC)': ['amy@corp.io'],
        });
      });
    });
  },
);
