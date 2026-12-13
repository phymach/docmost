import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CreateGroupDto, DefaultGroup } from '../dto/create-group.dto';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';
import { UpdateGroupDto } from '../dto/update-group.dto';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { GroupRepo } from '@docmost/db/repos/group/group.repo';
import { GroupUserRepo } from '@docmost/db/repos/group/group-user.repo';
import { Group, InsertableGroup, User } from '@docmost/db/types/entity.types';
import { CursorPaginationResult } from '@docmost/db/pagination/cursor-pagination';
import { GroupUserService } from './group-user.service';
import { executeTx } from '@docmost/db/utils';
import { InjectKysely } from 'nestjs-kysely';
import { AuditEvent, AuditResource } from '../../../common/events/audit-events';
import { diffAuditTrackedFields } from '../../../common/helpers';
import {
  AUDIT_SERVICE,
  IAuditService,
} from '../../../integrations/audit/audit.service';

@Injectable()
export class GroupService {
  constructor(
    private groupRepo: GroupRepo,
    private groupUserRepo: GroupUserRepo,
    @Inject(forwardRef(() => GroupUserService))
    private groupUserService: GroupUserService,
    @InjectKysely() private readonly db: KyselyDB,
    @Inject(AUDIT_SERVICE) private readonly auditService: IAuditService,
  ) {}

  async getGroupInfo(
    groupId: string,
    workspaceId: string,
    opts?: { adminView?: boolean },
  ): Promise<Group> {
    const group = await this.groupRepo.findById(groupId, workspaceId, {
      includeMemberCount: true,
      adminView: opts?.adminView,
    });

    if (!group) {
      throw new NotFoundException('Group not found');
    }

    const childGroups = await this.groupRepo.getChildGroups(
      groupId,
      workspaceId,
      opts,
    );

    return { ...group, childGroups } as Group;
  }

  /**
   * Checks that parentGroupId can sit above groupId (or above a group that
   * does not exist yet when groupId is omitted).
   */
  private async validateParentGroup(
    parentGroupId: string,
    workspaceId: string,
    groupId?: string,
  ): Promise<Group> {
    const parent = await this.groupRepo.findById(parentGroupId, workspaceId);
    if (!parent) {
      throw new BadRequestException('Parent group not found');
    }
    if (parent.isDefault) {
      throw new BadRequestException(
        'The default group cannot be used as a parent group',
      );
    }
    if (
      groupId &&
      (await this.groupRepo.isSelfOrDescendant(groupId, parentGroupId))
    ) {
      throw new BadRequestException(
        'A group cannot be placed under itself or one of its sub-groups',
      );
    }
    return parent;
  }

  async createGroup(
    authUser: User,
    workspaceId: string,
    createGroupDto: CreateGroupDto,
    trx?: KyselyTransaction,
  ): Promise<Group> {
    const groupExists = await this.groupRepo.findByName(
      createGroupDto.name,
      workspaceId,
    );
    if (groupExists) {
      throw new BadRequestException('Group name already exists');
    }
    if (createGroupDto.parentGroupId) {
      await this.validateParentGroup(createGroupDto.parentGroupId, workspaceId);
    }

    const insertableGroup: InsertableGroup = {
      name: createGroupDto.name,
      description: createGroupDto.description,
      parentGroupId: createGroupDto.parentGroupId ?? null,
      isDefault: false,
      creatorId: authUser.id,
      workspaceId: workspaceId,
    };

    const createdGroup = await this.groupRepo.insertGroup(insertableGroup, trx);

    if (createGroupDto?.userIds && createGroupDto.userIds.length > 0) {
      await this.groupUserService.addUsersToGroupBatch(
        createGroupDto.userIds,
        createdGroup.id,
        workspaceId,
      );
    }

    this.auditService.log({
      event: AuditEvent.GROUP_CREATED,
      resourceType: AuditResource.GROUP,
      resourceId: createdGroup.id,
      changes: {
        after: {
          name: createdGroup.name,
          description: createdGroup.description,
          parentGroupId: createdGroup.parentGroupId,
        },
      },
    });

    return createdGroup;
  }

  async updateGroup(
    workspaceId: string,
    updateGroupDto: UpdateGroupDto,
    opts?: { adminView?: boolean },
  ): Promise<Group> {
    const group = await this.groupRepo.findById(
      updateGroupDto.groupId,
      workspaceId,
      { includeMemberCount: true, adminView: opts?.adminView },
    );

    if (!group) {
      throw new NotFoundException('Group not found');
    }

    if (group.isDefault) {
      throw new BadRequestException('You cannot update a default group');
    }

    const groupBefore = {
      name: group.name,
      description: group.description,
      parentGroupId: group.parentGroupId,
    };

    const parentChanged =
      updateGroupDto.parentGroupId !== undefined &&
      (updateGroupDto.parentGroupId ?? null) !== (group.parentGroupId ?? null);

    if (parentChanged && updateGroupDto.parentGroupId) {
      await this.validateParentGroup(
        updateGroupDto.parentGroupId,
        workspaceId,
        group.id,
      );
    }

    if (updateGroupDto.name) {
      const existingGroup = await this.groupRepo.findByName(
        updateGroupDto.name,
        workspaceId,
      );

      if (existingGroup && group.name !== existingGroup.name) {
        throw new BadRequestException('Group name already exists');
      }

      group.name = updateGroupDto.name;
    }

    if (updateGroupDto.description) {
      group.description = updateGroupDto.description;
    }

    if (parentChanged) {
      // members of this group and of the groups under it stop inheriting
      // from the old parent chain, so they are treated like removed members
      const [oldAncestorIds, userIds] = await Promise.all([
        this.groupRepo.getAncestorIds(group.id),
        this.groupUserRepo.getUserIdsByGroupId(group.id),
      ]);
      const lostAccess =
        await this.groupUserService.getGroupAccess(oldAncestorIds);

      await executeTx(this.db, async (trx) => {
        await this.groupRepo.update(
          {
            name: updateGroupDto.name,
            description: updateGroupDto.description,
            parentGroupId: updateGroupDto.parentGroupId ?? null,
          },
          group.id,
          workspaceId,
          trx,
        );
        await this.groupUserService.removeWatchersAndFavoritesWithoutAccess(
          userIds,
          lostAccess.spaceIds,
          trx,
        );
      });

      await this.groupUserService.revokeRealtimeAccess(userIds, lostAccess);

      const updated = await this.groupRepo.findById(group.id, workspaceId, {
        includeMemberCount: true,
        adminView: opts?.adminView,
      });
      Object.assign(group, updated);
    } else {
      await this.groupRepo.update(
        {
          name: updateGroupDto.name,
          description: updateGroupDto.description,
        },
        group.id,
        workspaceId,
      );
    }

    const changes = diffAuditTrackedFields(
      ['name', 'description', 'parentGroupId'],
      updateGroupDto,
      groupBefore,
      group,
    );

    if (changes) {
      this.auditService.log({
        event: AuditEvent.GROUP_UPDATED,
        resourceType: AuditResource.GROUP,
        resourceId: group.id,
        changes,
      });
    }

    return group;
  }

  async getWorkspaceGroups(
    workspaceId: string,
    paginationOptions: PaginationOptions,
    opts?: { adminView?: boolean },
  ): Promise<CursorPaginationResult<Group>> {
    return this.groupRepo.getGroupsPaginated(
      workspaceId,
      paginationOptions,
      opts,
    );
  }

  async deleteGroup(groupId: string, workspaceId: string): Promise<void> {
    const group = await this.findAndValidateGroup(groupId, workspaceId);
    if (group.isDefault) {
      throw new BadRequestException('You cannot delete a default group');
    }

    // members of sub-groups lose this group's access and, because the
    // sub-groups are detached, the access of every group above it too
    const lineageIds = await this.groupRepo.getAncestorIds(groupId, {
      includeSelf: true,
    });
    const [userIds, groupAccess] = await Promise.all([
      this.groupUserRepo.getUserIdsByGroupId(groupId),
      this.groupUserService.getGroupAccess(lineageIds),
    ]);

    // TODO: use queue instead
    await executeTx(this.db, async (trx) => {
      await this.groupRepo.delete(groupId, workspaceId, { trx });
      await this.groupUserService.removeWatchersAndFavoritesWithoutAccess(
        userIds,
        groupAccess.spaceIds,
        trx,
      );
    });

    await this.groupUserService.revokeRealtimeAccess(userIds, groupAccess);

    this.auditService.log({
      event: AuditEvent.GROUP_DELETED,
      resourceType: AuditResource.GROUP,
      resourceId: groupId,
      changes: {
        before: {
          name: group.name,
          description: group.description,
        },
      },
    });
  }

  async findAndValidateGroup(
    groupId: string,
    workspaceId: string,
    trx?: KyselyTransaction,
  ): Promise<Group> {
    const group = await this.groupRepo.findById(groupId, workspaceId, {
      trx,
    });
    if (!group) {
      throw new NotFoundException('Group not found');
    }

    return group;
  }
}
