import { Module } from '@nestjs/common';
import { GroupService } from './services/group.service';
import { GroupController } from './group.controller';
import { GroupUserService } from './services/group-user.service';
import { DirectorySyncService } from './directory-sync/directory-sync.service';
import { LdapDirectoryClient } from './directory-sync/ldap-directory.client';

@Module({
  imports: [],
  controllers: [GroupController],
  providers: [
    GroupService,
    GroupUserService,
    DirectorySyncService,
    LdapDirectoryClient,
  ],
  exports: [GroupService, GroupUserService, DirectorySyncService],
})
export class GroupModule {}
