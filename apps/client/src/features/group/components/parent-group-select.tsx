import React, { useEffect, useState } from "react";
import { useDebouncedValue } from "@mantine/hooks";
import { Select } from "@mantine/core";
import { useGetGroupsQuery } from "@/features/group/queries/group-query.ts";
import { IGroup } from "@/features/group/types/group.types.ts";
import { useTranslation } from "react-i18next";

interface ParentGroupSelectProps {
  value: string | null;
  onChange: (value: string | null) => void;
  // the group being edited: it cannot be placed under itself
  excludeGroupId?: string;
  // shown for the current parent before the list has loaded it
  initialLabel?: string | null;
}

type Option = { value: string; label: string };

export function ParentGroupSelect({
  value,
  onChange,
  excludeGroupId,
  initialLabel,
}: ParentGroupSelectProps) {
  const { t } = useTranslation();
  const [searchValue, setSearchValue] = useState("");
  const [debouncedQuery] = useDebouncedValue(searchValue, 300);
  const { data: groups } = useGetGroupsQuery({
    query: debouncedQuery,
    limit: 25,
  });
  const [options, setOptions] = useState<Option[]>(
    value && initialLabel ? [{ value, label: initialLabel }] : [],
  );

  useEffect(() => {
    if (!value || !initialLabel) return;
    setOptions((prev) =>
      prev.find((p) => p.value === value)
        ? prev
        : [{ value, label: initialLabel }, ...prev],
    );
  }, [value, initialLabel]);

  useEffect(() => {
    if (!groups) return;
    const found = groups.items
      .filter((group: IGroup) => !group.isDefault && group.id !== excludeGroupId)
      .map((group: IGroup) => ({ value: group.id, label: group.name }));

    // keep what was already listed so the selected option never disappears
    setOptions((prev) => [
      ...prev,
      ...found.filter((g) => !prev.find((p) => p.value === g.value)),
    ]);
  }, [groups, excludeGroupId]);

  return (
    <Select
      label={t("Parent group")}
      description={t(
        "Members of this group also get everything the parent group has access to. Use it to place a section under its department.",
      )}
      placeholder={t("None")}
      data={options}
      value={value}
      onChange={onChange}
      searchable
      searchValue={searchValue}
      onSearchChange={setSearchValue}
      clearable
      variant="filled"
      nothingFoundMessage={t("No group found")}
      maxDropdownHeight={300}
    />
  );
}
