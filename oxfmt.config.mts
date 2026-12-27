import config from '@iobroker/ox-config/oxfmt.config.mjs';

export default {
    ...config,
    ignorePatterns: [...config.ignorePatterns, 'admin/', 'test/', '*.test.js', '**/adapter-config.d.ts'],
};
