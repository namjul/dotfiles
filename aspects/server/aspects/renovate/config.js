module.exports = {
  platform: "local",
  dryRun: "lookup",
  onboarding: false,
  requireConfig: "ignored",
  baseDir: "/tmp/renovate",
  cacheDir: "/var/cache/renovate",
  reportType: "file",
  reportPath: "/var/cache/renovate/report.json",
  extends: ["config:recommended"],
  enabledManagers: [
    "mise",
    "docker-compose",
    "dockerfile",
    "custom.regex",
  ],
  customManagers: [
    {
      customType: "regex",
      description: "Track pinned versions in server aspect mise.toml [vars]",
      managerFilePatterns: ["**/mise.toml"],
      matchStrings: [
        "#\\s*renovate:\\s*datasource=(?<datasource>\\S+)\\s+depName=(?<depName>\\S+)(?:\\s+versioning=(?<versioning>\\S+))?[ \\t]*\\r?\\n[A-Z0-9_]+\\s*=\\s*\"(?<currentValue>[^\"]+)\"",
      ],
    },
  ],
  packageRules: [
    {
      matchDatasources: ["docker"],
      versioning: "docker",
    },
  ],
};
