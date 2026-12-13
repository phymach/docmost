import { Injectable } from '@nestjs/common';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { dbOrTx } from '@docmost/db/utils';
import {
  Group,
  InsertableGroup,
  UpdatableGroup,
} from '@docmost/db/types/entity.types';
import { ExpressionBuilder, sql } from 'kysely';
import { PaginationOptions } from '../../pagination/pagination-options';
import { DB, Groups } from '@docmost/db/types/db';
import { DefaultGroup } from '../../../core/group/dto/create-group.dto';
import {
  CursorPaginationResult,
  executeWithCursorPagination,
} from '@docmost/db/pagination/cursor-pagination';
import { UserGroupRow } from './types';

@Injectable()
export class GroupRepo {
  constructor(@InjectKysely() private readonly db: KyselyDB) {}

  private baseFields: Array<keyof Groups> = [
    'id',
    'name',
    'description',
    'isDefault',
    'isExternal',
    'parentGroupId',
    'directoryKey',
    'creatorId',
    'workspaceId',
    'createdAt',
    'updatedAt',
    'deletedAt',
  ];

  async findById(
    groupId: string,
    workspaceId: string,
    opts?: {
      includeMemberCount?: boolean;
      adminView?: boolean;
      includeScimExternalId?: boolean;
      trx?: KyselyTransaction;
    },
  ): Promise<Group> {
    const db = dbOrTx(this.db, opts?.trx);
    return db
      .selectFrom('groups')
      .select(this.baseFields)
      .select((eb) => this.withParentGroupName(eb))
      .$if(opts?.includeMemberCount, (qb) =>
        qb.select((eb) => this.withMemberCount(eb, opts)),
      )
      .$if(opts?.includeScimExternalId, (qb) => qb.select('scimExternalId'))
      .where('id', '=', groupId)
      .where('workspaceId', '=', workspaceId)
      .executeTakeFirst();
  }

  async findByName(
    groupName: string,
    workspaceId: string,
    opts?: {
      includeMemberCount?: boolean;
      adminView?: boolean;
      includeScimExternalId?: boolean;
      trx?: KyselyTransaction;
    },
  ): Promise<Group> {
    const db = dbOrTx(this.db, opts?.trx);
    return db
      .selectFrom('groups')
      .select(this.baseFields)
      .$if(opts?.includeMemberCount, (qb) =>
        qb.select((eb) => this.withMemberCount(eb, opts)),
      )
      .$if(opts?.includeScimExternalId, (qb) => qb.select('scimExternalId'))
      .where(sql`LOWER(name)`, '=', sql`LOWER(${groupName})`)
      .where('workspaceId', '=', workspaceId)
      .executeTakeFirst();
  }

  async update(
    updatableGroup: UpdatableGroup,
    groupId: string,
    workspaceId: string,
    trx?: KyselyTransaction,
  ): Promise<void> {
    const db = dbOrTx(this.db, trx);

    await db
      .updateTable('groups')
      .set({ ...updatableGroup, updatedAt: new Date() })
      .where('id', '=', groupId)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }

  async insertGroup(
    insertableGroup: InsertableGroup,
    trx?: KyselyTransaction,
  ): Promise<Group> {
    const db = dbOrTx(this.db, trx);
    return db
      .insertInto('groups')
      .values(insertableGroup)
      .returning(this.baseFields)
      .executeTakeFirst();
  }

  async getDefaultGroup(
    workspaceId: string,
    trx: KyselyTransaction,
  ): Promise<Group> {
    const db = dbOrTx(this.db, trx);
    return (
      db
        .selectFrom('groups')
        .select(this.baseFields)
        // .select((eb) => this.withMemberCount(eb))
        .where('isDefault', '=', true)
        .where('workspaceId', '=', workspaceId)
        .executeTakeFirst()
    );
  }

  async createDefaultGroup(
    workspaceId: string,
    opts?: { userId?: string; trx?: KyselyTransaction },
  ): Promise<Group> {
    const { userId, trx } = opts;
    const insertableGroup: InsertableGroup = {
      name: DefaultGroup.EVERYONE,
      isDefault: true,
      creatorId: userId,
      workspaceId: workspaceId,
    };

    return this.insertGroup(insertableGroup, trx);
  }

  async getGroupsPaginated(
    workspaceId: string,
    pagination: PaginationOptions,
    opts?: { adminView?: boolean },
  ) {
    let baseQuery = this.db
      .selectFrom('groups')
      .select(this.baseFields)
      .select((eb) => this.withParentGroupName(eb))
      .select((eb) => this.withMemberCount(eb, opts))
      .where('workspaceId', '=', workspaceId);

    if (pagination.query) {
      baseQuery = baseQuery.where((eb) =>
        eb(
          sql`f_unaccent(name)`,
          'ilike',
          sql`f_unaccent(${'%' + pagination.query + '%'})`,
        ).or(
          sql`f_unaccent(description)`,
          'ilike',
          sql`f_unaccent(${'%' + pagination.query + '%'})`,
        ),
      );
    }

    const query = this.db.selectFrom(baseQuery.as('sub')).selectAll('sub');
    return executeWithCursorPagination(query, {
      perPage: pagination.limit,
      cursor: pagination.cursor,
      beforeCursor: pagination.beforeCursor,
      fields: [
        {
          expression: 'sub.memberCount',
          direction: 'desc',
          key: 'memberCount',
        },
        { expression: 'sub.name', direction: 'asc', key: 'name' },
        { expression: 'sub.id', direction: 'asc', key: 'id' },
      ],
      parseCursor: (cursor) => ({
        memberCount: parseInt(cursor.memberCount, 10),
        name: cursor.name,
        id: cursor.id,
      }),
    });
  }

  async getUserGroupsPaginated(
    userId: string,
    workspaceId: string,
    pagination: PaginationOptions,
  ): Promise<CursorPaginationResult<UserGroupRow>> {
    let baseQuery = this.db
      .selectFrom('groups')
      .select(['groups.id', 'groups.name', 'groups.isDefault'])
      .select((eb) => this.withMemberCount(eb, { adminView: true }))
      .select((eb) =>
        eb
          .selectFrom('spaceMembers')
          .innerJoin('spaces', 'spaces.id', 'spaceMembers.spaceId')
          .select((eb) =>
            eb.fn.count('spaceMembers.spaceId').distinct().as('count'),
          )
          .whereRef('spaceMembers.groupId', '=', 'groups.id')
          .where('spaces.deletedAt', 'is', null)
          .as('spaceCount'),
      )
      .where((eb) => this.isEffectiveMember(eb, userId))
      .where('groups.workspaceId', '=', workspaceId);

    if (pagination.query) {
      baseQuery = baseQuery.where(
        sql`f_unaccent(groups.name)`,
        'ilike',
        sql`f_unaccent(${'%' + pagination.query + '%'})`,
      );
    }

    const query = this.db.selectFrom(baseQuery.as('sub')).selectAll('sub');

    return executeWithCursorPagination(query, {
      perPage: pagination.limit,
      cursor: pagination.cursor,
      beforeCursor: pagination.beforeCursor,
      fields: [
        { expression: 'sub.name', direction: 'asc', key: 'name' },
        { expression: 'sub.id', direction: 'asc', key: 'id' },
      ],
      parseCursor: (cursor) => ({ name: cursor.name, id: cursor.id }),
    }) as Promise<CursorPaginationResult<UserGroupRow>>;
  }

  async countUserGroups(
    userId: string,
    workspaceId: string,
  ): Promise<number | string> {
    const row = await this.db
      .selectFrom('groups')
      .select((eb) => eb.fn.count('groups.id').as('count'))
      .where((eb) => this.isEffectiveMember(eb, userId))
      .where('groups.workspaceId', '=', workspaceId)
      .executeTakeFirst();

    return (row?.count ?? 0) as number | string;
  }

  withMemberCount(
    eb: ExpressionBuilder<DB, 'groups'>,
    opts?: { adminView?: boolean },
  ) {
    // counts members of this group and of every group under it, once each
    return eb
      .selectFrom('effectiveGroupUsers')
      .select((eb) =>
        eb.fn.count('effectiveGroupUsers.userId').distinct().as('count'),
      )
      .whereRef('effectiveGroupUsers.groupId', '=', 'groups.id')
      .$if(!opts?.adminView, (qb) =>
        qb
          .innerJoin(
            'users as groupMember',
            'groupMember.id',
            'effectiveGroupUsers.userId',
          )
          .where('groupMember.deactivatedAt', 'is', null),
      )
      .as('memberCount');
  }

  withParentGroupName(eb: ExpressionBuilder<DB, 'groups'>) {
    return eb
      .selectFrom('groups as parentGroup')
      .select('parentGroup.name')
      .whereRef('parentGroup.id', '=', 'groups.parentGroupId')
      .as('parentGroupName');
  }

  private isEffectiveMember(
    eb: ExpressionBuilder<DB, 'groups'>,
    userId: string,
  ) {
    return eb(
      'groups.id',
      'in',
      eb
        .selectFrom('effectiveGroupUsers')
        .select('effectiveGroupUsers.groupId')
        .where('effectiveGroupUsers.userId', '=', userId),
    );
  }

  /** The group itself and every group above it, nearest first. */
  async getAncestorIds(
    groupId: string,
    opts?: { includeSelf?: boolean; trx?: KyselyTransaction },
  ): Promise<string[]> {
    const rows = await dbOrTx(this.db, opts?.trx)
      .selectFrom('groupClosure')
      .select('ancestorId')
      .where('descendantId', '=', groupId)
      .$if(!opts?.includeSelf, (qb) => qb.where('depth', '>', 0))
      .orderBy('depth', 'asc')
      .execute();
    return rows.map((r) => r.ancestorId);
  }

  /** True when candidateId is groupId or sits anywhere under it. */
  async isSelfOrDescendant(
    groupId: string,
    candidateId: string,
    opts?: { trx?: KyselyTransaction },
  ): Promise<boolean> {
    const row = await dbOrTx(this.db, opts?.trx)
      .selectFrom('groupClosure')
      .select('depth')
      .where('ancestorId', '=', groupId)
      .where('descendantId', '=', candidateId)
      .executeTakeFirst();
    return !!row;
  }

  async getChildGroups(
    groupId: string,
    workspaceId: string,
    opts?: { adminView?: boolean },
  ) {
    return this.db
      .selectFrom('groups')
      .select(this.baseFields)
      .select((eb) => this.withMemberCount(eb, opts))
      .where('parentGroupId', '=', groupId)
      .where('workspaceId', '=', workspaceId)
      .orderBy('name', 'asc')
      .execute();
  }

  async findDirectoryGroups(
    workspaceId: string,
    opts?: { trx?: KyselyTransaction },
  ): Promise<Group[]> {
    return dbOrTx(this.db, opts?.trx)
      .selectFrom('groups')
      .select(this.baseFields)
      .where('workspaceId', '=', workspaceId)
      .where('directoryKey', 'is not', null)
      .execute();
  }

  async delete(
    groupId: string,
    workspaceId: string,
    opts?: { trx?: KyselyTransaction },
  ): Promise<void> {
    const { trx } = opts;
    const db = dbOrTx(this.db, trx);

    await db
      .deleteFrom('groups')
      .where('id', '=', groupId)
      .where('workspaceId', '=', workspaceId)
      .execute();
  }
}
