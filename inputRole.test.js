'use strict';

const { expect } = require('chai');
const { INPUT_ROLES, inputRole } = require('./lib/inputRole');
const jsonConfig = require('./admin/jsonConfig.json');

describe('input role', () => {
    it('is the generic sensor role if none is selected', () => {
        expect(inputRole(undefined)).to.equal('sensor');
        expect(inputRole('')).to.equal('sensor');
    });

    it('is the selected role', () => {
        expect(inputRole('sensor.window')).to.equal('sensor.window');
    });

    it('falls back to the generic sensor role for an unknown role', () => {
        expect(inputRole('switch')).to.equal('sensor');
    });

    it('offers the same roles in the GPIO table, with the generic sensor as default', () => {
        const column = jsonConfig.items._gpios.items.gpioSettings.items.find(item => item.attr === 'role');
        expect(column?.options?.map(option => option.value)).to.deep.equal(INPUT_ROLES);
        expect(column?.default).to.equal(INPUT_ROLES[0]);
    });
});
