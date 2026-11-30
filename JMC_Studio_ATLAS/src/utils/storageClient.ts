/**
 * Frontend HTTP client for JMC STORAGE ENGINE (SQLite WAL library, templates, versions, .jmcp bundles).
 */

const H = { 'x-jmc-studio': '1' };

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...H, ...(init?.headers || {}) } });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data as T;
}

export interface SqliteProjectSummary {
  id: string;
  name: string;
  folder: string;
  favorite: boolean;
  archived: boolean;
  bpm: number;
  timeSignature: string;
  durationSec: number;
  trackCount: number;
  recordedCount: number;
  template: number;
  aspectRatio: string;
  tags: string[];
  updatedAt: number;
}

export interface SessionTemplateItem {
  id: string;
  name: string;
  category: string;
  description: string;
  builtin: boolean;
}

export function listSqliteProjects(query?: { search?: string; folder?: string; tag?: string; favoriteOnly?: boolean }) {
  const p = new URLSearchParams();
  if (query?.search) p.set('search', query.search);
  if (query?.folder) p.set('folder', query.folder);
  if (query?.tag) p.set('tag', query.tag);
  if (query?.favoriteOnly) p.set('favorite', '1');
  const qs = p.toString() ? `?${p.toString()}` : '';
  return jsonFetch<{ projects: SqliteProjectSummary[]; folders: string[]; tags: string[] }>(`/api/storage/projects${qs}`);
}

export function saveSqliteProject(project: unknown, versionLabel?: string) {
  return jsonFetch<{ project: SqliteProjectSummary }>('/api/storage/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project, versionLabel }),
  });
}

export function getSqliteProject(id: string) {
  return jsonFetch<{ project: Record<string, unknown> }>(`/api/storage/projects/${encodeURIComponent(id)}`);
}

export function deleteSqliteProject(id: string) {
  return jsonFetch<{ ok: boolean }>(`/api/storage/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function listSessionTemplates() {
  return jsonFetch<{ templates: SessionTemplateItem[] }>('/api/storage/templates');
}

export function instantiateSessionTemplate(templateId: string, name?: string) {
  return jsonFetch<{ project: Record<string, unknown> }>('/api/storage/templates', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instantiateTemplateId: templateId, overrides: name ? { name } : {} }),
  });
}

export async function exportJmcpBundle(projectId: string): Promise<Blob> {
  const res = await fetch(`/api/storage/projects/${encodeURIComponent(projectId)}/bundle`, { headers: H });
  if (!res.ok) throw new Error('No se pudo exportar paquete .jmcp');
  return res.blob();
}

export function importJmcpBundle(zipBytes: ArrayBuffer) {
  return jsonFetch<{ project: SqliteProjectSummary }>('/api/storage/bundle/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: zipBytes,
  });
}
