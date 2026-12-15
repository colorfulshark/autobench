/** POSIX path helpers (remote paths are always POSIX). */

export function purePosixJoin(value: string): string {
  const parts = value.split('/').filter((part, index) => part !== '' || index === 0);
  const absolute = value.startsWith('/');
  const joined = parts.join('/').replace(/\/+/g, '/');
  return absolute ? joined : joined;
}

export function posixJoin(...parts: string[]): string {
  return purePosixJoin(parts.filter((part) => part !== '').join('/'));
}

export function posixDirname(value: string): string {
  const normalized = purePosixJoin(value);
  const index = normalized.lastIndexOf('/');
  if (index < 0) return '.';
  if (index === 0) return '/';
  return normalized.slice(0, index);
}

export function posixBasename(value: string): string {
  const normalized = purePosixJoin(value);
  const index = normalized.lastIndexOf('/');
  return index < 0 ? normalized : normalized.slice(index + 1);
}
