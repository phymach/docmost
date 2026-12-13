import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { executeTx } from '@docmost/db/utils';
import { GroupRepo } from '@docmost/db/repos/group/group.repo';
import { Group } from '@docmost/db/types/entity.types';
import { EnvironmentService } from '../../../integrations/environment/environment.service';
import { GroupAccess, GroupUserService } from '../services/group-user.service';
import { LdapDirectoryClient } from './ldap-directory.client';
import {
  buildDesiredState,
  DesiredGroup,
  DirectoryEntry,
} from './directory-sync.plan';

export type DirectorySyncResult = {
  workspaceId: string;
  /** false when another sync of this workspace was already running */
  ran: boolean;
  directoryEntries: number;
  skippedEntries: number;
  /** people in the directory who have a Docmost account */
  matchedUsers: number;
  /** people in the directory with no Docmost account yet */
  unmatchedUsers: number;
  groupsCreated: number;
  groupsAdopted: number;
  membershipsAdded: number;
  membershipsRemoved: number;
};

export type DirectorySyncStatus = {
  enabled: boolean;
  running: boolean;
  intervalMs: number | null;
  lastRunAt: Date | null;
  lastError: string | null;
  lastResults: DirectorySyncResult[];
};

const FIRST_RUN_DELAY_MS = 30_000;

/**
 * Keeps department and section groups, and who is in them, in step with
 * AD/LDAP. Groups it manages carry a directory_key; their members are
 * replaced by what the directory says on every run. Groups without a
 * directory_key are never touched.
 */
@Injectable()
export class DirectorySyncService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(DirectorySyncService.name);
  private timer: NodeJS.Timeout | null = null;
  private firstRun: NodeJS.Timeout | null = null;
  private running = false;
  private lastRunAt: Date | null = null;
  private lastError: string | null = null;
  private lastResults: DirectorySyncResult[] = [];

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly groupRepo: GroupRepo,
    private readonly groupUserService: GroupUserService,
    private readonly ldapDirectoryClient: LdapDirectoryClient,
    private readonly environmentService: EnvironmentService,
  ) {}

  onApplicationBootstrap() {
    if (!this.environmentService.isLdapSyncEnabled()) return;

    const intervalMs = this.environmentService.getLdapSyncIntervalMs();
    const tick = () =>
      this.runSync().catch((err) =>
        this.logger.error(`Directory sync failed: ${err?.message}`),
      );

    this.firstRun = setTimeout(tick, FIRST_RUN_DELAY_MS);
    this.firstRun.unref();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
    this.logger.log(
      `AD/LDAP directory sync enabled, every ${Math.round(intervalMs / 1000)}s`,
    );
  }

  onModuleDestroy() {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.timer) clearInterval(this.timer);
  }

  getStatus(): DirectorySyncStatus {
    const enabled = this.environmentService.isLdapSyncEnabled();
    return {
      enabled,
      running: this.running,
      intervalMs: enabled
        ? this.environmentService.getLdapSyncIntervalMs()
        : null,
      lastRunAt: this.lastRunAt,
      lastError: this.lastError,
      lastResults: this.lastResults,
    };
  }

  /** Reads the directory once and applies it to every workspace. */
  async runSync(): Promise<DirectorySyncResult[]> {
    if (!this.environmentService.isLdapSyncEnabled()) {
      throw new Error('AD/LDAP directory sync is not configured');
    }
    if (this.running) {
      return this.lastResults;
    }

    this.running = true;
    try {
      const entries = await this.ldapDirectoryClient.fetchEntries();

      // an empty answer is far more likely a wrong base DN or filter than an
      // empty company: applying it would remove everyone from every group
      if (entries.length === 0) {
        throw new Error(
          'The directory returned no users, nothing was changed. Check LDAP_SYNC_BASE_DN and LDAP_SYNC_USER_FILTER.',
        );
      }

      const workspaces = await this.db
        .selectFrom('workspaces')
        .select('id')
        .where('deletedAt', 'is', null)
        .execute();

      const results: DirectorySyncResult[] = [];
      for (const workspace of workspaces) {
        results.push(await this.syncWorkspace(workspace.id, entries));
      }

      this.lastResults = results;
      this.lastError = null;
      this.lastRunAt = new Date();
      for (const r of results) {
        this.logger.log(
          `Directory sync for workspace ${r.workspaceId}: ` +
            `${r.directoryEntries} directory users, ${r.matchedUsers} matched, ` +
            `${r.groupsCreated} groups created, ${r.membershipsAdded} members added, ` +
            `${r.membershipsRemoved} removed`,
        );
      }
      return results;
    } catch (err: any) {
      this.lastError = err?.message ?? String(err);
      this.lastRunAt = new Date();
      throw err;
    } finally {
      this.running = false;
    }
  }

  /** Applies directory entries to one workspace. */
  async syncWorkspace(
    workspaceId: string,
    entries: DirectoryEntry[],
    existingTrx?: KyselyTransaction,
  ): Promise<DirectorySyncResult> {
    const desired = buildDesiredState(entries);

    const result: DirectorySyncResult = {
      workspaceId,
      ran: false,
      directoryEntries: entries.length,
      skippedEntries: desired.skippedEntries,
      matchedUsers: 0,
      unmatchedUsers: 0,
      groupsCreated: 0,
      groupsAdopted: 0,
      membershipsAdded: 0,
      membershipsRemoved: 0,
    };

    let removedUserIds: string[] = [];
    let lostAccess: GroupAccess = { spaceIds: [], pageIds: [] };

    const apply = async (trx: KyselyTransaction) => {
      // one sync per workspace at a time, across all server instances
      const lock = await sql<{ locked: boolean }>`
        SELECT pg_try_advisory_xact_lock(hashtext(${'directory_sync:' + workspaceId})) AS locked
      `.execute(trx);
      if (!lock.rows[0]?.locked) return;
      result.ran = true;

      const users = await trx
        .selectFrom('users')
        .select(['id', 'email'])
        .where('workspaceId', '=', workspaceId)
        .where('deletedAt', 'is', null)
        .execute();
      const userIdByEmail = new Map(
        users.map((u) => [u.email.toLowerCase(), u.id]),
      );

      const managed = await this.groupRepo.findDirectoryGroups(workspaceId, {
        trx,
      });
      const groupByKey = new Map(managed.map((g) => [g.directoryKey, g]));

      // groups whose place in the hierarchy or whose members shrink: access
      // inherited through them has to be re-checked afterwards
      const lineageIds = new Set<string>();
      const addLineage = async (groupId: string) => {
        const ids = await this.groupRepo.getAncestorIds(groupId, {
          includeSelf: true,
          trx,
        });
        ids.forEach((id) => lineageIds.add(id));
      };
      const reparentedGroupIds: string[] = [];

      for (const want of desired.groups) {
        const parentId = want.parentKey
          ? (groupByKey.get(want.parentKey)?.id ?? null)
          : null;
        const existing = groupByKey.get(want.key);

        if (existing) {
          // the name is left alone so an admin can rename a synced group
          if ((existing.parentGroupId ?? null) !== parentId) {
            await addLineage(existing.id);
            reparentedGroupIds.push(existing.id);
            await this.groupRepo.update(
              { parentGroupId: parentId },
              existing.id,
              workspaceId,
              trx,
            );
          }
          continue;
        }

        const group = await this.createOrAdoptGroup(
          want,
          parentId,
          workspaceId,
          trx,
          result,
        );
        if (group) groupByKey.set(want.key, group);
      }

      // desired direct members per managed group
      const wantedMembers = new Map<string, Set<string>>();
      for (const group of groupByKey.values()) {
        wantedMembers.set(group.id, new Set());
      }
      for (const [email, key] of desired.membership) {
        const userId = userIdByEmail.get(email);
        if (!userId) {
          result.unmatchedUsers++;
          continue;
        }
        result.matchedUsers++;
        const group = groupByKey.get(key);
        if (group) wantedMembers.get(group.id).add(userId);
      }

      const managedGroupIds = [...wantedMembers.keys()];
      const currentRows = managedGroupIds.length
        ? await trx
            .selectFrom('groupUsers')
            .select(['groupId', 'userId'])
            .where('groupId', 'in', managedGroupIds)
            .execute()
        : [];
      const currentMembers = new Map<string, Set<string>>();
      for (const row of currentRows) {
        if (!currentMembers.has(row.groupId)) {
          currentMembers.set(row.groupId, new Set());
        }
        currentMembers.get(row.groupId).add(row.userId);
      }

      const removed = new Set<string>();
      for (const groupId of managedGroupIds) {
        const wanted = wantedMembers.get(groupId);
        const current = currentMembers.get(groupId) ?? new Set<string>();

        const toAdd = [...wanted].filter((id) => !current.has(id));
        const toRemove = [...current].filter((id) => !wanted.has(id));

        if (toRemove.length > 0) {
          await addLineage(groupId);
          await trx
            .deleteFrom('groupUsers')
            .where('groupId', '=', groupId)
            .where('userId', 'in', toRemove)
            .execute();
          toRemove.forEach((id) => removed.add(id));
          result.membershipsRemoved += toRemove.length;
        }

        if (toAdd.length > 0) {
          await trx
            .insertInto('groupUsers')
            .values(toAdd.map((userId) => ({ userId, groupId })))
            .onConflict((oc) => oc.columns(['userId', 'groupId']).doNothing())
            .execute();
          result.membershipsAdded += toAdd.length;
        }
      }

      // members of a moved group lose what the old parent chain gave them
      for (const groupId of reparentedGroupIds) {
        const rows = await trx
          .selectFrom('effectiveGroupUsers')
          .select('userId')
          .distinct()
          .where('groupId', '=', groupId)
          .execute();
        rows.forEach((r) => removed.add(r.userId));
      }

      removedUserIds = [...removed];
      if (removedUserIds.length > 0 && lineageIds.size > 0) {
        lostAccess = await this.groupUserService.getGroupAccess(
          [...lineageIds],
          { trx },
        );
        // only strips users who no longer reach the space some other way
        await this.groupUserService.removeWatchersAndFavoritesWithoutAccess(
          removedUserIds,
          lostAccess.spaceIds,
          trx,
        );
      }
    };

    await executeTx(this.db, apply, existingTrx);

    await this.groupUserService.revokeRealtimeAccess(removedUserIds, lostAccess);

    return result;
  }

  private async createOrAdoptGroup(
    want: DesiredGroup,
    parentId: string | null,
    workspaceId: string,
    trx: KyselyTransaction,
    result: DirectorySyncResult,
  ): Promise<Group | null> {
    let name = want.name;
    const sameName = await this.groupRepo.findByName(name, workspaceId, {
      trx,
    });

    if (sameName?.isDefault) {
      this.logger.warn(
        `Directory ${want.kind} "${want.name}" has the name of the default group and was skipped`,
      );
      return null;
    }

    if (sameName && !sameName.directoryKey) {
      // a group an admin created by hand for the same department: take it
      // over, with the spaces and pages already granted to it
      if (
        parentId &&
        (await this.groupRepo.isSelfOrDescendant(sameName.id, parentId, {
          trx,
        }))
      ) {
        this.logger.warn(
          `Group "${sameName.name}" could not be linked to the directory: it sits above its own department`,
        );
        return null;
      }
      await this.groupRepo.update(
        { directoryKey: want.key, isExternal: true, parentGroupId: parentId },
        sameName.id,
        workspaceId,
        trx,
      );
      result.groupsAdopted++;
      return {
        ...sameName,
        directoryKey: want.key,
        isExternal: true,
        parentGroupId: parentId,
      };
    }

    if (sameName) {
      // taken by another synced group, e.g. a department literally named
      // "A / B" next to section B of department A
      name = `${want.name} (${want.kind})`;
      if (await this.groupRepo.findByName(name, workspaceId, { trx })) {
        this.logger.warn(
          `Directory ${want.kind} "${want.name}" was skipped: its name is already in use`,
        );
        return null;
      }
    }

    const created = await this.groupRepo.insertGroup(
      {
        name,
        description: 'Synced from AD/LDAP',
        isDefault: false,
        isExternal: true,
        directoryKey: want.key,
        parentGroupId: parentId,
        workspaceId,
      },
      trx,
    );
    result.groupsCreated++;
    return created;
  }
}
