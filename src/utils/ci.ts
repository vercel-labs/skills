const CI_ENV_VARS = [
  'CI',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'CIRCLECI',
  'TRAVIS',
  'BUILDKITE',
  'JENKINS_URL',
  'TEAMCITY_VERSION',
] as const;

export function isCI(): boolean {
  return CI_ENV_VARS.some((envVar) => Boolean(process.env[envVar]));
}
