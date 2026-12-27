import config from '@iobroker/ox-config';

export default {
    ...config,
    // files to exclude from linting
    ignorePatterns: ['admin/words.js', '**/adapter-config.d.ts', '*.test.js', 'test/**/*.js', '*.config.mts'],
};
