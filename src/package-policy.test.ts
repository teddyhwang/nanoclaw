import { describe, expect, it } from 'vitest';
import { parseStoredPackages, validatePackageList } from './package-policy.js';

describe('package policy', () => {
  it('permits empty configs and preserves approved names at the combined limit', () => {
    expect(parseStoredPackages({ packages_apt: '[]', packages_npm: '[]' })).toEqual({ apt: [], npm: [] });
    const apt = Array.from({ length: 18 }, (_, i) => `fixture_a+1.${i}`);
    const npm = ['@fixture-scope/tool_1.0', 'fixture-kit'];
    const packages_apt = JSON.stringify(apt);
    expect(parseStoredPackages({ packages_apt, packages_npm: JSON.stringify(npm) })).toEqual({ apt, npm });
    const packages_npm = JSON.stringify([...npm, 'fixture']);
    expect(() => parseStoredPackages({ packages_apt, packages_npm })).toThrow(/20/);
  });

  it('rejects malformed arrays and non-string entries without coercion or filtering', () => {
    const invalid = [null, {}, 'fixture', [0], [false], [['fixture']], ['fixture', ''], Array(1), Array(21).fill('x')];
    for (const value of invalid) {
      expect(() => validatePackageList('packages_apt', value)).toThrow(/Invalid packages_apt/);
      expect(() => validatePackageList('packages_npm', value)).toThrow(/Invalid packages_npm/);
    }
  });

  it('requires bare names for the selected manager', () => {
    for (const name of ['-fixture', 'Fixture', 'fixture\n', 'fixture name', 'fixture@1', 'fixture/tool', '@fixture/']) {
      expect(() => validatePackageList('packages_apt', [name])).toThrow();
      expect(() => validatePackageList('packages_npm', [name])).toThrow();
    }
    expect(() => validatePackageList('packages_apt', ['@fixture/tool'])).toThrow();
    expect(() => validatePackageList('packages_npm', ['fixture+1'])).toThrow();
  });
});
