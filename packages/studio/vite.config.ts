import { defineConfig, type Plugin } from 'vite';

/**
 * KaTeX's stylesheet lists every font as woff2, woff and ttf. Browsers the
 * studio supports all load woff2, so the other two are left out of the bundle.
 */
function katexWoff2Only(): Plugin {
  return {
    name: 'katex-woff2-only',
    enforce: 'pre',
    transform(code, id) {
      if (!/katex(\.min)?\.css$/.test(id)) return undefined;
      return code.replace(/,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g, '');
    },
  };
}

export default defineConfig({
  root: 'src/ui',
  base: './',
  oxc: { jsx: { runtime: 'automatic' } },
  plugins: [katexWoff2Only()],
  build: {
    outDir: '../../dist/ui',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    rolldownOptions: {
      onwarn: (warning, warn) => {
        if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') warn(warning);
      },
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'react',
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 5,
            },
            { name: 'icons', test: /node_modules[\\/]lucide-react[\\/]/, priority: 4 },
            { name: 'math', test: /node_modules[\\/]katex[\\/]/, priority: 3 },
            {
              name: 'mcp-apps',
              test: /node_modules[\\/](@modelcontextprotocol|zod|@standard-schema)[\\/]/,
              priority: 2,
            },
            { name: 'markdown', test: /node_modules[\\/]/, priority: 1 },
          ],
        },
      },
    },
  },
});
