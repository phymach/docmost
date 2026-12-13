import { useGroupQuery } from "@/features/group/queries/group-query";
import { Link, useParams } from "react-router-dom";
import { Group, Title, Text, Anchor, Badge } from "@mantine/core";
import { formatMemberCount } from "@/lib";
import AddGroupMemberModal from "@/features/group/components/add-group-member-modal";
import React, { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useDisclosure } from "@mantine/hooks";
import EditGroupModal from "@/features/group/components/edit-group-modal.tsx";
import GroupActionMenu from "@/features/group/components/group-action-menu.tsx";
import useUserRole from "@/hooks/use-user-role.tsx";
import { useTranslation } from "react-i18next";

export default function GroupDetails() {
  const { groupId } = useParams();
  const { data: group, isLoading } = useGroupQuery(groupId);
  const [opened, { open, close }] = useDisclosure(false);
  const { isAdmin } = useUserRole();
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  // the group list seeds this cache entry without sub-groups, so always
  // load the full record when the page opens
  useEffect(() => {
    if (groupId) {
      queryClient.invalidateQueries({ queryKey: ["group", groupId] });
    }
  }, [groupId]);

  return (
    <>
      {group && (
        <div>
          {/* Todo: back navigation */}
          <Group gap="xs">
            <Title order={4}>{group.name}</Title>
            {group.directoryKey && (
              <Badge size="sm" variant="light" color="gray">
                AD/LDAP
              </Badge>
            )}
          </Group>
          <Text c="dimmed">{group.description}</Text>

          {group.parentGroupId && (
            <Text size="sm" mt="xs">
              {t("Parent group")}:{" "}
              <Anchor
                component={Link}
                to={`/settings/groups/${group.parentGroupId}`}
                size="sm"
              >
                {group.parentGroupName}
              </Anchor>
            </Text>
          )}

          {group.childGroups?.length > 0 && (
            <Group gap="xs" mt="xs">
              <Text size="sm">{t("Sub-groups")}:</Text>
              {group.childGroups.map((child) => (
                <Anchor
                  key={child.id}
                  component={Link}
                  to={`/settings/groups/${child.id}`}
                  size="sm"
                >
                  {child.name} ({formatMemberCount(child.memberCount, t)})
                </Anchor>
              ))}
            </Group>
          )}

          <Group my="md" justify="flex-end">
            {isAdmin && (
              <>
                {/* members of a synced group come from the directory */}
                {!group.directoryKey && <AddGroupMemberModal />}
                <GroupActionMenu />
              </>
            )}
          </Group>
        </div>
      )}

      <EditGroupModal opened={opened} onClose={close} />
    </>
  );
}
