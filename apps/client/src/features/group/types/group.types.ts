export interface IGroup {
  groupId: string;
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  creatorId: string | null;
  workspaceId: string;
  createdAt: Date;
  updatedAt: Date;
  // counts members of the groups under this one too
  memberCount: number;
  parentGroupId?: string | null;
  parentGroupName?: string | null;
  // set on groups managed by AD/LDAP sync
  directoryKey?: string | null;
  isExternal?: boolean;
  // only on the single-group response
  childGroups?: IGroup[];
}

// a member row of a group: someone listed through a sub-group is not a
// direct member
export interface IGroupMemberFlags {
  isDirectMember?: boolean;
  inheritedFromGroupName?: string | null;
}

export interface IDirectorySyncResult {
  ran: boolean;
  directoryEntries: number;
  skippedEntries: number;
  matchedUsers: number;
  unmatchedUsers: number;
  groupsCreated: number;
  groupsAdopted: number;
  membershipsAdded: number;
  membershipsRemoved: number;
}

export interface IDirectorySyncStatus {
  enabled: boolean;
  running: boolean;
  intervalMs: number | null;
  lastRunAt: string | null;
  lastError: string | null;
  lastResults: IDirectorySyncResult[];
}
