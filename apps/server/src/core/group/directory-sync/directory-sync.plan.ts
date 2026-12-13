/**
 * Turns the people read from AD/LDAP into the groups Docmost should have and
 * the one group each person belongs to. Pure: no database, no network.
 *
 * A person with a department and a section belongs to the section group,
 * which sits under the department group and so inherits what the department
 * is granted. A person with only a department belongs to the department
 * group directly.
 */
export type DirectoryEntry = {
  email: string;
  department?: string | null;
  section?: string | null;
};

export type DesiredGroup = {
  /** stable identity of the group across syncs, stored in groups.directory_key */
  key: string;
  name: string;
  kind: 'department' | 'section';
  parentKey: string | null;
};

export type DesiredState = {
  /** parents are listed before the groups under them */
  groups: DesiredGroup[];
  /** lower-cased email -> key of the group the person belongs to */
  membership: Map<string, string>;
  /** entries that could not be used: no email, or neither department nor section */
  skippedEntries: number;
};

const clean = (value?: string | null): string =>
  (value ?? '').replace(/\s+/g, ' ').trim();

export const departmentKey = (department: string): string =>
  `dept:${department.toLowerCase()}`;

export const sectionKey = (department: string, section: string): string =>
  `section:${department.toLowerCase()}/${section.toLowerCase()}`;

export function buildDesiredState(entries: DirectoryEntry[]): DesiredState {
  const departments = new Map<string, DesiredGroup>();
  const sections = new Map<string, DesiredGroup>();
  const membership = new Map<string, string>();
  let skippedEntries = 0;

  for (const entry of entries) {
    const email = clean(entry.email).toLowerCase();
    const department = clean(entry.department);
    const section = clean(entry.section);

    if (!email || (!department && !section)) {
      skippedEntries++;
      continue;
    }

    let memberOf: string;

    if (department) {
      const deptKey = departmentKey(department);
      if (!departments.has(deptKey)) {
        departments.set(deptKey, {
          key: deptKey,
          name: department,
          kind: 'department',
          parentKey: null,
        });
      }
      memberOf = deptKey;
    }

    if (section) {
      const secKey = sectionKey(department, section);
      if (!sections.has(secKey)) {
        sections.set(secKey, {
          key: secKey,
          // section names repeat across departments ("Section 1"), group
          // names must be unique in a workspace
          name: department ? `${department} / ${section}` : section,
          kind: 'section',
          parentKey: department ? departmentKey(department) : null,
        });
      }
      memberOf = secKey;
    }

    membership.set(email, memberOf);
  }

  return {
    groups: [...departments.values(), ...sections.values()],
    membership,
    skippedEntries,
  };
}
