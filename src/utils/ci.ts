const CI_VARS =
  'CI GITHUB_ACTIONS GITLAB_CI CIRCLECI TRAVIS BUILDKITE JENKINS_URL TEAMCITY_VERSION'.split(' ');

export function isCI(): boolean {
  return CI_VARS.some((k) => Boolean(process.env[k]));
}
