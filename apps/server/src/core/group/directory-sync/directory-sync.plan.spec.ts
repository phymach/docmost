import { buildDesiredState } from './directory-sync.plan';

describe('buildDesiredState', () => {
  it('puts a person in their section, under the department', () => {
    const state = buildDesiredState([
      { email: 'Amy@Corp.io', department: 'Manufacturing', section: 'Section 1' },
    ]);

    expect(state.groups).toEqual([
      {
        key: 'dept:manufacturing',
        name: 'Manufacturing',
        kind: 'department',
        parentKey: null,
      },
      {
        key: 'section:manufacturing/section 1',
        name: 'Manufacturing / Section 1',
        kind: 'section',
        parentKey: 'dept:manufacturing',
      },
    ]);
    expect([...state.membership]).toEqual([
      ['amy@corp.io', 'section:manufacturing/section 1'],
    ]);
  });

  it('puts a person without a section directly in the department', () => {
    const state = buildDesiredState([
      { email: 'bob@corp.io', department: 'Sales', section: null },
    ]);
    expect(state.groups.map((g) => g.key)).toEqual(['dept:sales']);
    expect(state.membership.get('bob@corp.io')).toBe('dept:sales');
  });

  it('keeps same-named sections of different departments apart', () => {
    const state = buildDesiredState([
      { email: 'a@corp.io', department: 'Manufacturing', section: 'Section 1' },
      { email: 'b@corp.io', department: 'Quality', section: 'Section 1' },
    ]);
    const sections = state.groups.filter((g) => g.kind === 'section');
    expect(sections.map((g) => g.name)).toEqual([
      'Manufacturing / Section 1',
      'Quality / Section 1',
    ]);
    expect(new Set(sections.map((g) => g.key)).size).toBe(2);
  });

  it('treats spelling that differs only in case or spacing as one group', () => {
    const state = buildDesiredState([
      { email: 'a@corp.io', department: 'Sales ' },
      { email: 'b@corp.io', department: 'sales' },
      { email: 'c@corp.io', department: ' SALES' },
    ]);
    expect(state.groups).toHaveLength(1);
    expect(state.groups[0].name).toBe('Sales');
  });

  it('lists every department before any section', () => {
    const state = buildDesiredState([
      { email: 'a@corp.io', department: 'A', section: 'A1' },
      { email: 'b@corp.io', department: 'B', section: 'B1' },
    ]);
    expect(state.groups.map((g) => g.kind)).toEqual([
      'department',
      'department',
      'section',
      'section',
    ]);
  });

  it('skips entries with no email or with neither department nor section', () => {
    const state = buildDesiredState([
      { email: '', department: 'Sales' },
      { email: 'x@corp.io', department: '  ', section: null },
      { email: 'ok@corp.io', department: 'Sales' },
    ]);
    expect(state.skippedEntries).toBe(2);
    expect([...state.membership.keys()]).toEqual(['ok@corp.io']);
  });

  it('makes a section with no department a top-level group', () => {
    const state = buildDesiredState([{ email: 'a@corp.io', section: 'Lab' }]);
    expect(state.groups).toEqual([
      { key: 'section:/lab', name: 'Lab', kind: 'section', parentKey: null },
    ]);
  });
});
