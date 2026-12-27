const RELEASES_URL = "https://api.github.com/repos/Mike-Luo-Leap/HomeworkAttention/releases?per_page=10";

export async function getLatestReleaseVersion(includePrerelease: boolean): Promise<string | null> {
  const response = await fetch(RELEASES_URL, {
    headers: { Accept: "application/vnd.github+json" },
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`GitHub 返回 HTTP ${response.status}`);
  }
  const releases: unknown = await response.json();
  if (!Array.isArray(releases)) {
    throw new Error("GitHub Releases 数据格式无效");
  }
  const release = releases.find((entry: unknown): entry is {
    tag_name: string;
    draft?: boolean;
    prerelease?: boolean;
  } => (
    entry !== null
    && typeof entry === "object"
    && "tag_name" in entry
    && typeof entry.tag_name === "string"
    && (!("draft" in entry) || entry.draft !== true)
    && (includePrerelease || !("prerelease" in entry) || entry.prerelease !== true)
  ));
  if (!release) return null;

  const version = release.tag_name.replace(/^v/i, "");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`无法识别 Release 版本号：${release.tag_name}`);
  }
  return version;
}

export function compareVersions(left: string, right: string): number {
  const parse = (version: string): { core: number[]; prerelease: string[] } => {
    const [withoutBuild] = version.split("+", 2);
    const [coreVersion, prereleaseVersion] = withoutBuild.split("-", 2);
    return {
      core: coreVersion.split(".").map(Number),
      prerelease: prereleaseVersion ? prereleaseVersion.split(".") : [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] > b.core[index] ? 1 : -1;
  }
  if (!a.prerelease.length || !b.prerelease.length) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length ? -1 : 1;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const aPart = a.prerelease[index];
    const bPart = b.prerelease[index];
    if (aPart === undefined || bPart === undefined) return aPart === bPart ? 0 : aPart === undefined ? -1 : 1;
    if (aPart === bPart) continue;
    const aNumeric = /^\d+$/.test(aPart);
    const bNumeric = /^\d+$/.test(bPart);
    if (aNumeric && bNumeric) return Number(aPart) > Number(bPart) ? 1 : -1;
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return aPart > bPart ? 1 : -1;
  }
  return 0;
}
