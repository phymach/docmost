import { Injectable } from '@nestjs/common';
import { readFileSync } from 'fs';
import { Client } from 'ldapts';
import { EnvironmentService } from '../../../integrations/environment/environment.service';
import { DirectoryEntry } from './directory-sync.plan';

const firstValue = (value: unknown): string | null => {
  const v = Array.isArray(value) ? value[0] : value;
  if (v === undefined || v === null) return null;
  return Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
};

/** Reads people and their department/section attributes from AD/LDAP. */
@Injectable()
export class LdapDirectoryClient {
  constructor(private readonly environmentService: EnvironmentService) {}

  async fetchEntries(): Promise<DirectoryEntry[]> {
    const config = this.environmentService.getLdapSyncConfig();

    const tlsOptions = {
      rejectUnauthorized: config.tlsRejectUnauthorized,
      ...(config.tlsCaFile ? { ca: [readFileSync(config.tlsCaFile)] } : {}),
    };

    const client = new Client({
      url: config.url,
      timeout: 60_000,
      connectTimeout: 15_000,
      ...(config.url.toLowerCase().startsWith('ldaps://')
        ? { tlsOptions }
        : {}),
    });

    try {
      if (config.startTls) {
        await client.startTLS(tlsOptions);
      }
      await client.bind(config.bindDn, config.bindPassword);

      const attributes = [
        config.emailAttribute,
        config.departmentAttribute,
        config.sectionAttribute,
      ].filter(Boolean);

      // paged, Active Directory returns at most 1000 entries per request
      const { searchEntries } = await client.search(config.baseDn, {
        scope: 'sub',
        filter: config.userFilter,
        attributes,
        paged: { pageSize: 500 },
      });

      return searchEntries.map((entry) => ({
        email: firstValue(entry[config.emailAttribute]) ?? '',
        department: config.departmentAttribute
          ? firstValue(entry[config.departmentAttribute])
          : null,
        section: config.sectionAttribute
          ? firstValue(entry[config.sectionAttribute])
          : null,
      }));
    } catch (err: any) {
      // ldapts errors often carry only a result code in the message
      const detail = [err?.name, err?.message?.trim()].filter(Boolean).join(': ');
      throw new Error(`LDAP request to ${config.url} failed (${detail})`);
    } finally {
      await client.unbind().catch(() => undefined);
    }
  }
}
