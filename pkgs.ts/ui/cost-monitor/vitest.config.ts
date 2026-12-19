import { defineConfig } from 'vitest/config';

import { workspaceAliases } from '../../vitest.alias.js';

export default defineConfig({
    resolve: { alias: [...workspaceAliases] },
    test: {
        include: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.{ts,tsx}'],
        environment: 'happy-dom',
    },
});
