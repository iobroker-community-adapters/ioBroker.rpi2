'use strict';

const { expect } = require('chai');
const { ThrottleMonitor } = require('./lib/throttleMonitor');

describe('ThrottleMonitor', () => {
    let states, warnings, output, monitor;

    beforeEach(() => {
        states = {};
        warnings = [];
        const adapter = {
            log: { warn: text => warnings.push(text) },
            extendObject: async () => {},
            setState: async (id, val) => (states[id] = val),
        };
        monitor = new ThrottleMonitor(/** @type {any} */ (adapter), async () => output);
    });

    async function check(newOutput) {
        output = newOutput;
        await monitor.check();
        return Object.keys(states).filter(id => states[id]);
    }

    it('does not warn if everything is fine', async () => {
        expect(await check('throttled=0x0\n')).to.be.empty;
        expect(Object.keys(states)).to.have.length(8);
        expect(warnings).to.be.empty;
    });

    ['under_voltage', 'frequency_capped', 'throttled', 'soft_temp_limit'].forEach((id, bit) => {
        it(`detects ${id}`, async () => {
            expect(await check(`throttled=0x${(1 << bit).toString(16)}\n`)).to.deep.equal([`raspberry.${id}`]);
            expect(warnings).to.have.length(1);
        });

        it(`detects ${id} between two checks`, async () => {
            await check('throttled=0x0\n');
            const mask = (1 << (bit + 16)).toString(16);
            expect(await check(`throttled=0x${mask}\n`)).to.deep.equal([`raspberry.${id}_occurred`]);
            expect(warnings).to.have.length(1);
        });
    });

    it('warns only once per condition', async () => {
        await check('throttled=0x10001\n');
        await check('throttled=0x10000\n');
        await check('throttled=0x10001\n');
        expect(warnings).to.have.length(1);
    });

    it('warns once and writes no states if vcgencmd does not work', async () => {
        await check('error=1 error_msg="Command not registered"');
        await check('');
        expect(warnings).to.have.length(1);
        expect(states).to.deep.equal({});
    });
});
