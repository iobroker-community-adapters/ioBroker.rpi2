'use strict';

const { execFile } = require('node:child_process');

// Bits of `vcgencmd get_throttled`: `bit` is set while the condition is active, `bit + 16` if it occurred since boot.
// https://www.raspberrypi.com/documentation/computers/os.html#get_throttled
const conditions = [
    { bit: 0, id: 'under_voltage', name: 'Under-voltage' },
    { bit: 1, id: 'frequency_capped', name: 'CPU frequency capped' },
    { bit: 2, id: 'throttled', name: 'CPU throttled' },
    { bit: 3, id: 'soft_temp_limit', name: 'Soft temperature limit reached' },
];

/**
 * @returns {Promise<string>} output of `vcgencmd get_throttled`, e.g. "throttled=0x50005"
 */
function readThrottled() {
    return new Promise((resolve, reject) => {
        execFile('vcgencmd', ['get_throttled'], { timeout: 5000 }, (error, stdout) =>
            error ? reject(error) : resolve(stdout),
        );
    });
}

/**
 * Detects under-voltage and a throttled CPU.
 */
class ThrottleMonitor {
    /**
     * @param adapter {ioBroker.Adapter} the adapter
     * @param read {() => Promise<string>} returns the output of `vcgencmd get_throttled`
     */
    constructor(adapter, read = readThrottled) {
        this.adapter = adapter;
        this.read = read;
        this.created = new Set();
        this.warned = new Set();
    }

    /**
     * Updates the states and warns once per condition until the adapter is restarted.
     */
    async check() {
        let mask;
        try {
            const stdout = await this.read();
            mask = parseInt(stdout.split('throttled=')[1], 16);
            if (isNaN(mask)) {
                throw new Error(`unexpected output "${stdout.trim()}"`);
            }
        } catch (e) {
            this.warnOnce('error', `Cannot detect under-voltage and throttling: ${e.message.trim()}`);
            return;
        }

        for (const { bit, id, name } of conditions) {
            const active = (mask & (1 << bit)) !== 0;
            const occurred = (mask & (1 << (bit + 16))) !== 0;
            await this.writeState(id, name, active);
            await this.writeState(`${id}_occurred`, `${name} (since boot)`, occurred);
            if (active || occurred) {
                this.warnOnce(
                    id,
                    `${name} ${active ? 'right now' : 'since the last boot'}, check power supply and cooling`,
                );
            }
        }
    }

    /**
     * @param key {string} what the warning is about
     * @param text {string} text to log
     */
    warnOnce(key, text) {
        if (!this.warned.has(key)) {
            this.warned.add(key);
            this.adapter.log.warn(text);
        }
    }

    /**
     * @param id {string} state id below raspberry
     * @param name {string} name of the state
     * @param value {boolean} value of the state
     */
    async writeState(id, name, value) {
        if (!this.created.has(id)) {
            await this.adapter.extendObject(`raspberry.${id}`, {
                type: 'state',
                common: { name, type: 'boolean', role: 'indicator', read: true, write: false },
                native: {},
            });
            this.created.add(id);
        }
        await this.adapter.setState(`raspberry.${id}`, value, true);
    }
}

module.exports = { ThrottleMonitor };
