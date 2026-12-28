'use strict';

/** Roles an input can get in the GPIO table, the first one is the default. */
const INPUT_ROLES = [
    'sensor',
    'sensor.contact',
    'sensor.door',
    'sensor.window',
    'sensor.motion',
    'sensor.presence',
    'sensor.alarm',
    'sensor.alarm.flood',
    'sensor.alarm.fire',
    'sensor.alarm.co',
    'sensor.alarm.secure',
    'sensor.alarm.power',
    'sensor.light',
    'sensor.lock',
    'sensor.rain',
    'sensor.noise',
    'sensor.switch',
];

/**
 * Role of the state of an input.
 *
 * @param role {string | undefined} role selected in the GPIO table
 * @returns {string} the selected role, or the default if none or an unknown one is set
 */
function inputRole(role) {
    return role && INPUT_ROLES.includes(role) ? role : INPUT_ROLES[0];
}

module.exports = { INPUT_ROLES, inputRole };
