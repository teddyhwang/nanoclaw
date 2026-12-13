import type { ContainerConfigRow } from './types.js';

// Match install_packages on the host and in the agent runner. Stored configs
// may be empty, but the complete set passed to one build must fit the limit.
const MAX_PACKAGES = 20;
const names = {
  packages_apt: /^[a-z0-9][a-z0-9._+-]*$/,
  packages_npm: /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/,
};

type PackageColumn = keyof typeof names;

export function validatePackageList(column: PackageColumn, value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_PACKAGES) {
    throw new Error(`Invalid ${column}: expected an array of at most ${MAX_PACKAGES} package names`);
  }
  const result: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const name: unknown = value[i];
    if (typeof name !== 'string' || !names[column].test(name)) {
      throw new Error(`Invalid ${column} package name at index ${i}`);
    }
    result.push(name);
  }
  return result;
}

function parseList(column: PackageColumn, raw: string): string[] {
  let value: unknown;
  try {
    if (typeof raw === 'string') value = JSON.parse(raw);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    // Report the column, not the raw JSON excerpt in the parser error.
    value = undefined;
  }
  return validatePackageList(column, value);
}

export function parseStoredPackages(row: Pick<ContainerConfigRow, PackageColumn>) {
  const apt = parseList('packages_apt', row.packages_apt);
  const npm = parseList('packages_npm', row.packages_npm);
  if (apt.length + npm.length > MAX_PACKAGES) {
    throw new Error(`Invalid package configuration: at most ${MAX_PACKAGES} apt and npm packages combined`);
  }
  return { apt, npm };
}
