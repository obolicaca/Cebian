import { vfs } from '@/lib/persistence/vfs';
import { CEBIAN_SKILLS_DIR, SKILL_ENTRY_FILE } from '@/lib/persistence/vfs-paths';

/** Files are bundled with the extension; an existing user copy always wins. */
export type DefaultSkillPackage = {
  name: string;
  files: Readonly<Record<string, string>>;
};

const encoder = new TextEncoder();

/**
 * 历史官方内置默认技能的内容指纹（SHA-256）。
 *
 * 用于备份导出与恢复阶段识别「用户从未修改过的官方内置技能」：
 * - 导出端跳过未改动的内置技能，避免旧版默认文件污染新版本；
 * - 恢复端跳过历史旧备份里的未改动内置技能，防止旧备份反向降级新版默认技能；
 * - 一旦用户改动过任意文件（哪怕一个字符或增删文件），目录指纹即不匹配，完整保留用户版本。
 */
const HISTORICAL_DEFAULT_SKILL_DIGESTS: Readonly<Record<string, readonly string[]>> = {
  'skill-creator': [
    '00aee5886da6fcea385fc638af1ea890ab95facf24941818f0fc80e881b789f2', // c26129d
    '0c8a7d872686bed8111b80f0871233833f92a5e978d4208f4a945976b3c28d69', // 9f1e390
    '0ea993ac02bb04c479d4cacb3a24c318ed268fb0b8c4a0206e8633a11cb82796', // 7a365bf
    '31ab4447f4fe63555a9254caa6a2f821c1e7a0a9db47d0435d3b0e5ddc26e025', // feece3c
    '5e04dfc3b1d2bd6d13e8ab4aa96c5260771c872d1b25a234af04759dd64b3a2c', // f3d2b2f
    'd84f4e57a5debd9886d678b4b76c7a72f3005c7b0c99ab9ed9a9881cf83c1a12', // 3d53d0b
    '2588ef76a0f20b4dc0aea1ab8418fa6013d0e542a3d9c7be3d2a172efd0c88cd', // 9d52fd7
    '82a4753d1a42c0e810c29cf97f72b2bb694c19912d391c8a3b7a50a46efe8597', // 056fca6
    '5207f77227c3267eeb5b1aa8c9966b0f5a75ce21e20b350951e811b939cbeff1', // f6455d1
    'f615729312e2bc812adba7f6f859aaf607252b16491f3d40d179ba6d3123bba8', // 7867d54
    '64c7ad40b3094054e00d491af04e5916fbcddfb943c28f645bf4760974c24193', // b53db1d
  ],
  'find-skills': [
    '9bd73117df5e2374027c644b25069749f376e6bb8b05641cb0ee774ed28e7e70', // 9f1e390
  ],
};

async function sha256Hex(data: Uint8Array): Promise<string> {
  // 拷贝到独立 Uint8Array，确保满足 Web Crypto BufferSource 严格类型且无 view offset 偏差。
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 计算单个技能目录的规范化内容指纹：按相对路径字典序汇总全部文件的 SHA-256。
 * 目录内任意文件改动、增删或重命名都会产生不同指纹。
 */
export async function computeSkillPackageDigest(
  files: Readonly<Record<string, Uint8Array | string>>,
): Promise<string> {
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const lines: string[] = [];
  for (const [relPath, content] of entries) {
    const bytes = typeof content === 'string' ? encoder.encode(content) : content;
    lines.push(`${relPath}\0${await sha256Hex(bytes)}\n`);
  }
  return sha256Hex(encoder.encode(lines.join('')));
}

const currentDigestCache = new WeakMap<readonly DefaultSkillPackage[], Promise<Map<string, string>>>();

function currentPackageDigests(packages: readonly DefaultSkillPackage[]): Promise<Map<string, string>> {
  let cached = currentDigestCache.get(packages);
  if (!cached) {
    cached = Promise.all(
      packages.map(async (pkg) => [pkg.name, await computeSkillPackageDigest(pkg.files)] as const),
    ).then((pairs) => new Map(pairs));
    currentDigestCache.set(packages, cached);
  }
  return cached;
}

/**
 * 判断某个技能目录是否与当前或历史官方内置默认技能完全一致（未改动）。
 * 非内置技能名直接返回 `false`。
 */
export async function isUnmodifiedDefaultSkill(
  skillName: string,
  files: Readonly<Record<string, Uint8Array | string>>,
  packages: readonly DefaultSkillPackage[],
): Promise<boolean> {
  const currentMap = await currentPackageDigests(packages);
  const currentDigest = currentMap.get(skillName);
  const historical = Object.hasOwn(HISTORICAL_DEFAULT_SKILL_DIGESTS, skillName)
    ? HISTORICAL_DEFAULT_SKILL_DIGESTS[skillName]
    : undefined;
  if (!currentDigest && !historical?.length) return false;
  if (Object.keys(files).length === 0) return false;

  const actual = await computeSkillPackageDigest(files);
  if (currentDigest && actual === currentDigest) return true;
  return historical?.includes(actual) ?? false;
}

export async function installDefaultSkills(packages: readonly DefaultSkillPackage[]): Promise<void> {
  for (const skill of packages) {
    const root = `${CEBIAN_SKILLS_DIR}/${skill.name}`;
    if (await vfs.exists(`${root}/${SKILL_ENTRY_FILE}`)) continue;

    // On a previous interrupted install, preserve any user files and fill
    // only missing bundled files. Write SKILL.md last so the scanner never
    // indexes an incomplete package.
    const files = Object.entries(skill.files).sort(([a], [b]) =>
      a === SKILL_ENTRY_FILE ? 1 : b === SKILL_ENTRY_FILE ? -1 : a.localeCompare(b));
    for (const [relativePath, contents] of files) {
      if (!relativePath || relativePath.startsWith('/') || relativePath.includes('\\') || relativePath.split('/').some((part) => !part || part === '.' || part === '..')) {
        throw new Error(`Unsafe bundled skill path: ${relativePath}`);
      }
      const path = `${root}/${relativePath}`;
      if (await vfs.exists(path)) continue;
      await vfs.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
      await vfs.writeFile(path, contents);
    }
  }
}
