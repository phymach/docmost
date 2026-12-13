import { type Kysely, sql } from 'kysely';

/**
 * Group hierarchy (department -> section).
 *
 * groups.parent_group_id links a group to the group above it. group_closure
 * holds every (ancestor, descendant) pair, including each group paired with
 * itself, and is kept in step by triggers so that no code path that writes to
 * groups can leave it stale. effective_group_users lists a user under every
 * group they belong to directly or through a group below it; permission
 * queries read it in place of group_users.
 */
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .alterTable('groups')
    .addColumn('parent_group_id', 'uuid', (col) =>
      col.references('groups.id').onDelete('set null'),
    )
    // identifies a group managed by the AD/LDAP directory sync
    .addColumn('directory_key', 'text')
    .execute();

  await db.schema
    .createIndex('idx_groups_parent_group_id')
    .on('groups')
    .column('parent_group_id')
    .where('parent_group_id', 'is not', null)
    .execute();

  await db.schema
    .createIndex('idx_groups_workspace_directory_key')
    .on('groups')
    .columns(['workspace_id', 'directory_key'])
    .where('directory_key', 'is not', null)
    .unique()
    .execute();

  await db.schema
    .createTable('group_closure')
    .addColumn('ancestor_id', 'uuid', (col) =>
      col.notNull().references('groups.id').onDelete('cascade'),
    )
    .addColumn('descendant_id', 'uuid', (col) =>
      col.notNull().references('groups.id').onDelete('cascade'),
    )
    .addColumn('depth', 'integer', (col) => col.notNull())
    .addPrimaryKeyConstraint('group_closure_pkey', [
      'ancestor_id',
      'descendant_id',
    ])
    .execute();

  await db.schema
    .createIndex('idx_group_closure_descendant')
    .on('group_closure')
    .column('descendant_id')
    .execute();

  await sql`
    INSERT INTO group_closure (ancestor_id, descendant_id, depth)
    SELECT id, id, 0 FROM groups
  `.execute(db);

  await sql`
    CREATE FUNCTION groups_parent_check() RETURNS trigger AS $$
    BEGIN
      IF NEW.parent_group_id IS NULL THEN
        RETURN NEW;
      END IF;
      IF TG_OP = 'UPDATE'
        AND NEW.parent_group_id IS NOT DISTINCT FROM OLD.parent_group_id THEN
        RETURN NEW;
      END IF;

      -- one hierarchy change at a time per workspace, so two concurrent
      -- moves cannot build a cycle between them
      PERFORM pg_advisory_xact_lock(hashtext('group_hierarchy:' || NEW.workspace_id::text));

      IF NEW.parent_group_id = NEW.id THEN
        RAISE EXCEPTION 'A group cannot be its own parent'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM groups
        WHERE id = NEW.parent_group_id AND workspace_id = NEW.workspace_id
      ) THEN
        RAISE EXCEPTION 'Parent group must belong to the same workspace'
          USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (
        SELECT 1 FROM group_closure
        WHERE ancestor_id = NEW.id AND descendant_id = NEW.parent_group_id
      ) THEN
        RAISE EXCEPTION 'A group cannot be moved under one of its own sub-groups'
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql
  `.execute(db);

  await sql`
    CREATE FUNCTION groups_closure_sync() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        INSERT INTO group_closure (ancestor_id, descendant_id, depth)
        VALUES (NEW.id, NEW.id, 0);
      ELSE
        IF NEW.parent_group_id IS NOT DISTINCT FROM OLD.parent_group_id THEN
          RETURN NEW;
        END IF;
        -- detach this group and everything under it from the old ancestors
        DELETE FROM group_closure c
        WHERE c.descendant_id IN (
            SELECT s.descendant_id FROM group_closure s WHERE s.ancestor_id = NEW.id
          )
          AND c.ancestor_id NOT IN (
            SELECT s.descendant_id FROM group_closure s WHERE s.ancestor_id = NEW.id
          );
      END IF;

      IF NEW.parent_group_id IS NOT NULL THEN
        INSERT INTO group_closure (ancestor_id, descendant_id, depth)
        SELECT p.ancestor_id, s.descendant_id, p.depth + s.depth + 1
        FROM group_closure p
        CROSS JOIN group_closure s
        WHERE p.descendant_id = NEW.parent_group_id
          AND s.ancestor_id = NEW.id;
      END IF;
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql
  `.execute(db);

  await sql`
    CREATE TRIGGER groups_parent_check_trigger
    BEFORE INSERT OR UPDATE OF parent_group_id ON groups
    FOR EACH ROW EXECUTE FUNCTION groups_parent_check()
  `.execute(db);

  await sql`
    CREATE TRIGGER groups_closure_sync_trigger
    AFTER INSERT OR UPDATE OF parent_group_id ON groups
    FOR EACH ROW EXECUTE FUNCTION groups_closure_sync()
  `.execute(db);

  await sql`
    CREATE VIEW effective_group_users AS
    SELECT gc.ancestor_id AS group_id,
           gu.user_id,
           gu.group_id AS source_group_id
    FROM group_users gu
    JOIN group_closure gc ON gc.descendant_id = gu.group_id
  `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP VIEW IF EXISTS effective_group_users`.execute(db);
  await sql`DROP TRIGGER IF EXISTS groups_closure_sync_trigger ON groups`.execute(
    db,
  );
  await sql`DROP TRIGGER IF EXISTS groups_parent_check_trigger ON groups`.execute(
    db,
  );
  await sql`DROP FUNCTION IF EXISTS groups_closure_sync()`.execute(db);
  await sql`DROP FUNCTION IF EXISTS groups_parent_check()`.execute(db);
  await db.schema.dropTable('group_closure').ifExists().execute();
  await db.schema
    .dropIndex('idx_groups_workspace_directory_key')
    .ifExists()
    .execute();
  await db.schema.dropIndex('idx_groups_parent_group_id').ifExists().execute();
  await db.schema
    .alterTable('groups')
    .dropColumn('parent_group_id')
    .dropColumn('directory_key')
    .execute();
}
