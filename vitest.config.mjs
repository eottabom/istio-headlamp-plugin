import headlampConfig from '@kinvolk/headlamp-plugin/config/vite.config.mjs';
import { mergeConfig } from 'vitest/config';

/**
 * `@kinvolk/headlamp-plugin/lib/k8s/*` exists only in the running Headlamp, not
 * on disk. For the coverage of a file no test loads, Vitest resolves the file's
 * imports without running them, so give those paths a placeholder there. Tests
 * still have to mock them.
 */
const headlampRuntimePaths = {
  name: 'headlamp-runtime-paths',
  enforce: 'pre',
  resolveId(source, importer) {
    if (
      source.startsWith('@kinvolk/headlamp-plugin/lib/') &&
      importer?.includes('vitest-uncovered-coverage=true')
    ) {
      return `\0headlamp-runtime:${source}`;
    }
  },
};

export default mergeConfig(headlampConfig, { plugins: [headlampRuntimePaths] });
