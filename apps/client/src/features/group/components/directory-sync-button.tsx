import { Button, Tooltip } from "@mantine/core";
import { IconRefresh } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import {
  useDirectorySyncStatusQuery,
  useRunDirectorySyncMutation,
} from "@/features/group/queries/group-query.ts";

// Shown only when the server has AD/LDAP sync configured.
export default function DirectorySyncButton() {
  const { t } = useTranslation();
  const { data: status } = useDirectorySyncStatusQuery();
  const runSync = useRunDirectorySyncMutation();

  if (!status?.enabled) return null;

  const lastRun = status.lastRunAt
    ? t("Last synced: {{date}}", {
        date: new Date(status.lastRunAt).toLocaleString(),
      })
    : t("Not synced yet");
  const tooltip = status.lastError
    ? t("Last sync failed: {{error}}", { error: status.lastError })
    : lastRun;

  return (
    <Tooltip label={tooltip} multiline maw={360}>
      <Button
        variant="default"
        color={status.lastError ? "red" : undefined}
        leftSection={<IconRefresh size={16} />}
        loading={runSync.isPending || status.running}
        onClick={() => runSync.mutate()}
      >
        {t("Sync from AD/LDAP")}
      </Button>
    </Tooltip>
  );
}
