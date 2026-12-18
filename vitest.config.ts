import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { WxtVitest } from 'wxt/testing/vitest-plugin';

const JUST_BASH_ZLIB_SHIM = JSON.stringify(
  path.resolve(import.meta.dirname, 'lib/shims/node-zlib.ts').replace(/\\/g, '/'),
);

// WxtVitest 会：用内存版 @webext-core/fake-browser 注入 `browser` API、
// 读取 `wxt.config.ts` 的路径别名（`@/*` 等）与 `#imports` auto-import
// （但不执行 `wxt.config.ts` 的 `vite()` 回调）。测试因此能像生产代码一样 import 各模块。
//
// 单元测试就近协置：放在被测文件同目录下的同名 `*.test.ts`，只覆盖高风险逻辑，
// 不强求每个文件都有。顶层 test/ 目录留给将来真正串联多文件的 E2E/集成测试。
export default defineConfig({
  plugins: [
    WxtVitest(),
    {
      // WxtVitest 不会加载 wxt.config.ts 的 vite().resolve.alias，且 Vitest Node Runner
      // 会将裸 `node:zlib` 短路为原生模块；这里在转换 `just-bash/browser` 时显式指向浏览器 shim，
      // 确保 Vitest 端到端实测 `lib/shims/node-zlib.ts` 而非 Node 内置 `node:zlib`。
      name: 'cebian-just-bash-zlib-shim',
      transform(code, id) {
        if (id.replace(/\\/g, '/').includes('/node_modules/just-bash/') && code.includes('node:zlib')) {
          const rewritten = code.replace(
            /\bfrom\s*["']node:zlib["']/g,
            () => `from ${JUST_BASH_ZLIB_SHIM}`,
          );
          if (rewritten !== code) {
            return { code: rewritten, map: null };
          }
        }
      },
    },
  ],
  ssr: {
    noExternal: ['just-bash'],
  },
  test: {
    include: ['**/*.test.ts'],
    exclude: ['**/node_modules/**', '.wxt/**', '.output/**', 'dist/**', 'site/**'],
  },
});
