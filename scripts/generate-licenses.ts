#!/usr/bin/env node
/**
 * Generates ThirdPartyNoticeText.txt for bundled dependencies.
 * Run during build to ensure license compliance.
 */

import { writeFileSync, readFileSync, existsSync, realpathSync } from 'fs';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'path';

// Dependencies that get bundled into the CLI
const BUNDLED_PACKAGES = [
  '@clack/prompts',
  '@clack/core',
  'picocolors',
  'yaml',
  'simple-git',
  'xdg-basedir',
  'sisteransi',
  'is-unicode-supported',
];

interface PackageJsonInfo {
  name?: string;
  dependencies?: Record<string, string>;
  version?: string;
  license?: string | { type?: string };
  licenses?: Array<{ type?: string }>;
  repository?: string | { url?: string };
}

function getLicenseText(pkgPath: string): string {
  const possibleFiles = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'license.md'];
  for (const file of possibleFiles) {
    const filePath = join(pkgPath, file);
    if (existsSync(filePath)) {
      return readFileSync(filePath, 'utf-8').trim();
    }
  }
  return '';
}

function extractLicense(pkg: PackageJsonInfo): string {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license && typeof pkg.license.type === 'string') return pkg.license.type;
  if (Array.isArray(pkg.licenses) && pkg.licenses[0]?.type) return pkg.licenses[0].type;
  return 'UNKNOWN';
}

function normalizeRepositoryUrl(repo: PackageJsonInfo['repository']): string | undefined {
  const raw = typeof repo === 'string' ? repo : repo?.url;
  if (!raw) return undefined;
  let url = raw.trim();
  if (url.startsWith('git+')) url = url.slice(4);
  if (url.startsWith('github:')) {
    url = `https://github.com/${url.slice('github:'.length)}`;
  } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(url)) {
    url = `https://github.com/${url}`;
  } else if (url.startsWith('git://')) {
    url = `https://${url.slice('git://'.length)}`;
  }
  if (url.endsWith('.git')) url = url.slice(0, -4);
  return url;
}

function main() {
  console.log('Generating ThirdPartyNoticeText.txt...');

  // Skip license generation if cwd has no package.json (e.g. when npx runs from /Users/foo with no project)
  if (!existsSync(join(process.cwd(), 'package.json'))) {
    console.log(
      'No package.json in cwd — skipping license generation (npx run from non-project dir)'
    );
    writeFileSync('ThirdPartyNoticeText.txt', '/* No licenses generated — skipped */\n');
    return;
  }

  const packages: Array<{
    pkgName: string;
    pkgNameVersion: string;
    licenses: string;
    repository?: string;
    pkgPath: string;
  }> = [];

  const manifests = new Map<string, string>();
  for (const pkgName of BUNDLED_PACKAGES) {
    const path = join(process.cwd(), 'node_modules', pkgName, 'package.json');
    if (existsSync(path)) manifests.set(pkgName, path);
  }

  // Seed top-level packages first. Map iteration also visits dependencies added below.
  for (const [pkgName, pkgJsonPath] of manifests) {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as PackageJsonInfo;
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      if (!BUNDLED_PACKAGES.includes(name) || manifests.has(name)) continue;
      // Resolve from pnpm's real parent even when exports hides package.json.
      try {
        const path = findPackageJSON(name, realpathSync(pkgJsonPath));
        if (path) manifests.set(name, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error;
      }
    }

    const version = pkg.version ?? '0.0.0';
    packages.push({
      pkgName,
      pkgNameVersion: `${pkgName}@${version}`,
      licenses: extractLicense(pkg),
      repository: normalizeRepositoryUrl(pkg.repository),
      pkgPath: dirname(pkgJsonPath),
    });
  }

  if (packages.length === 0) {
    console.error(
      'Error: none of the bundled packages were found in node_modules. Run `pnpm install` before building.'
    );
    process.exit(1);
  }

  packages.sort((a, b) =>
    a.pkgNameVersion < b.pkgNameVersion ? -1 : a.pkgNameVersion > b.pkgNameVersion ? 1 : 0
  );

  const lines: string[] = [
    '/*!----------------- Skills CLI ThirdPartyNotices -------------------------------------------------------',
    '',
    'The Skills CLI incorporates third party material from the projects listed below.',
    'The original copyright notice and the license under which this material was received',
    'are set forth below. These licenses and notices are provided for informational purposes only.',
    '',
    '---------------------------------------------',
    'Third Party Code Components',
    '--------------------------------------------',
    '',
  ];

  for (const { pkgNameVersion, licenses, repository, pkgPath } of packages) {
    const licenseText = getLicenseText(pkgPath);

    lines.push('='.repeat(80));
    lines.push(`Package: ${pkgNameVersion}`);
    lines.push(`License: ${licenses}`);
    if (repository) {
      lines.push(`Repository: ${repository}`);
    }
    lines.push('-'.repeat(80));
    lines.push('');
    if (licenseText) {
      lines.push(licenseText);
    } else {
      // Fallback to generic MIT/ISC text
      if (licenses === 'MIT') {
        lines.push('MIT License');
        lines.push('');
        lines.push('Permission is hereby granted, free of charge, to any person obtaining a copy');
        lines.push('of this software and associated documentation files (the "Software"), to deal');
        lines.push('in the Software without restriction, including without limitation the rights');
        lines.push('to use, copy, modify, merge, publish, distribute, sublicense, and/or sell');
        lines.push('copies of the Software, and to permit persons to whom the Software is');
        lines.push('furnished to do so, subject to the following conditions:');
        lines.push('');
        lines.push(
          'The above copyright notice and this permission notice shall be included in all'
        );
        lines.push('copies or substantial portions of the Software.');
        lines.push('');
        lines.push('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR');
        lines.push('IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,');
        lines.push('FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE');
        lines.push('AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER');
        lines.push('LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,');
        lines.push('OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE');
        lines.push('SOFTWARE.');
      } else if (licenses === 'ISC') {
        lines.push('ISC License');
        lines.push('');
        lines.push('Permission to use, copy, modify, and/or distribute this software for any');
        lines.push('purpose with or without fee is hereby granted, provided that the above');
        lines.push('copyright notice and this permission notice appear in all copies.');
        lines.push('');
        lines.push('THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES');
        lines.push('WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF');
        lines.push('MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR');
        lines.push('ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES');
        lines.push('WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN');
        lines.push('ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING FROM,');
        lines.push('OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE');
        lines.push('SOFTWARE.');
      }
    }
    lines.push('');
    lines.push('');
  }

  lines.push('='.repeat(80));
  lines.push('*/');

  const content = lines.join('\n');
  writeFileSync('ThirdPartyNoticeText.txt', content);
  console.log('Generated ThirdPartyNoticeText.txt');
}

main();
